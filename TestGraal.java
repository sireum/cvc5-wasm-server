// Asks cvc5_server_graal.wasm queries in GraalWasm, with the settings of Sireum Logika.
// Usage: java -cp <GraalWasm jars> TestGraal.java cvc5_server_graal.wasm

import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.concurrent.LinkedBlockingQueue;
import org.graalvm.polyglot.Context;
import org.graalvm.polyglot.PolyglotException;
import org.graalvm.polyglot.Source;
import org.graalvm.polyglot.io.ByteSequence;

public class TestGraal {
    record Query(String name, String text, String expected) {}

    static final String PRODUCT = "(declare-const a Int) (declare-const b Int) (assert (> a 1)) (assert (> b 1))";

    static final Query[] QUERIES = {
        new Query("sat", "(declare-const x Int) (assert (> x 0)) (check-sat)", "sat"),
        new Query("unsat", "(assert false) (check-sat)", "unsat"),
        new Query("a model", "(set-option :produce-models true) (declare-const x Int) (assert (= x 42)) (check-sat) (get-value (x))", "sat ((x 42))"),
        new Query("64-bit multiplication", "(declare-const a (_ BitVec 64)) (declare-const b (_ BitVec 64)) (assert (= (bvmul a b) #x00000000DEADBEEF))"
            + " (assert (bvugt a #x0000000000000001)) (assert (bvugt b #x0000000000000001)) (check-sat)", "sat"),
        new Query("a quantifier", "(declare-fun f (Int) Int) (assert (forall ((x Int)) (> (f x) x))) (assert (< (f 3) 2)) (check-sat)", "unsat"),
        new Query("a datatype", "(declare-datatypes ((L 0)) (((nil) (cons (hd Int) (tl L))))) (declare-const l L) (assert ((_ is cons) l))"
            + " (assert (= l (tl l))) (check-sat)", "unsat"),
        new Query("strings", "(declare-const s String) (assert (= (str.len s) 3)) (assert (str.in_re s (re.+ (re.range \"a\" \"a\")))) (check-sat)", "sat"),
        new Query("a deep term", "(declare-const x Int) (assert (> " + "(+ 1 ".repeat(1000) + "x" + ")".repeat(1000) + " 0)) (check-sat)", "sat"),
        new Query("a resource limit", "(set-option :rlimit 10000) " + PRODUCT + " (assert (= (* a b) 1000000016000000063)) (check-sat)", "unknown"),
        new Query("a query after the limit", "(declare-const x Int) (assert (> x 0)) (assert (< x 0)) (check-sat)", "unsat"),
    };

    /** What one thread writes, another reads. The pipes of java.io wait in steps of a second. */
    static final class Pipe extends InputStream {
        private final LinkedBlockingQueue<byte[]> parts = new LinkedBlockingQueue<>();
        private byte[] part = new byte[0];
        private int at = 0;

        final OutputStream out = new OutputStream() {
            @Override public void write(int b) { parts.add(new byte[] {(byte) b}); }
            @Override public void write(byte[] b, int from, int n) { if (n > 0) parts.add(Arrays.copyOfRange(b, from, from + n)); }
            @Override public void close() { parts.add(new byte[0]); }
        };

        private boolean hasMore() throws IOException {
            try {
                while (part != null && at == part.length) {
                    byte[] next = parts.take();
                    at = 0;
                    part = next.length == 0 ? null : next;
                }
            } catch (InterruptedException e) {
                throw new IOException(e);
            }
            return part != null;
        }

        @Override public int read() throws IOException { return hasMore() ? part[at++] & 0xff : -1; }

        @Override public int read(byte[] b, int from, int n) throws IOException {
            if (n == 0) return 0;
            if (!hasMore()) return -1;
            int count = Math.min(n, part.length - at);
            System.arraycopy(part, at, b, from, count);
            at += count;
            return count;
        }
    }

    static String serve(String file, InputStream in, OutputStream out) {
        try (out; Context context = Context.newBuilder("wasm")
                .option("wasm.Builtins", "wasi_snapshot_preview1")
                .option("wasm.WasiConstantRandomGet", "true")
                .option("engine.WarnInterpreterOnly", "false")
                .arguments("wasm", new String[] {"cvc5_server"})
                .in(in).out(out).err(System.err).allowAllAccess(true).build()) {
            Source source = Source.newBuilder("wasm", ByteSequence.create(Files.readAllBytes(Path.of(file))), "cvc5_server").build();
            context.eval(source).newInstance().getMember("exports").getMember("_start").executeVoid();
            return "exit 0";
        } catch (PolyglotException e) {
            return e.isExit() ? "exit " + e.getExitStatus() : e.getMessage();
        } catch (IOException e) {
            return e.toString();
        }
    }

    static void send(DataOutputStream out, String text) throws IOException {
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        out.writeInt(bytes.length);
        out.write(bytes);
    }

    public static void main(String[] args) throws Exception {
        int rounds = args.length > 1 ? Integer.parseInt(args[1]) : 1;
        Pipe in = new Pipe(), out = new Pipe();
        String[] end = {"still running"};
        Thread server = new Thread(() -> end[0] = serve(args[0], in, out.out));
        server.setDaemon(true);
        server.start();
        DataOutputStream ask = new DataOutputStream(in.out);
        DataInputStream answers = new DataInputStream(out);
        int failures = 0;
        for (int round = 1; round <= rounds; round++) {
            for (Query q : QUERIES) {
                long start = System.nanoTime();
                String answer;
                try {
                    send(ask, "--full-saturate-quant");
                    send(ask, "(set-logic ALL) " + q.text);
                    byte[] bytes = new byte[answers.readInt()];
                    answers.readFully(bytes);
                    answer = new String(bytes, StandardCharsets.UTF_8).trim().replaceAll("\\s+", " ");
                } catch (IOException e) {
                    server.join(10000);
                    System.out.println("  FAIL  " + q.name + ": the server ended with " + end[0]);
                    System.exit(1);
                    return;
                }
                boolean isRight = answer.equals(q.expected) || q.expected.equals("unknown") && answer.startsWith("unknown");
                if (!isRight) failures++;
                if (!isRight || round == rounds) {
                    System.out.println("  " + (isRight ? "PASS  " : "FAIL  ") + q.name + " (" + (System.nanoTime() - start) / 1000000 + " ms)" + (isRight ? "" : ": " + answer));
                }
            }
        }
        ask.writeInt(0);
        server.join(10000);
        if (!end[0].equals("exit 0")) {
            failures++;
            System.out.println("  FAIL  the end: " + end[0]);
        }
        System.out.println(failures == 0 ? "All passed" : failures + " failed");
        System.exit(failures == 0 ? 0 : 1);
    }
}
