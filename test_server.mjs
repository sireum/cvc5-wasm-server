// Tests a server in V8 (the engine of Node and Chrome), or in wasmtime.
//
//     node test_server.mjs <server.wasm> [--wasmtime]
//
// Every suite asks all its queries in one run of the server.
import fs from "node:fs";
import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
const file = args.find((arg) => !arg.startsWith("--"));
const inWasmtime = args.includes("--wasmtime");
const isZ3 = file.includes("z3");

const sized = (text) => {
  const bytes = Buffer.from(text);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(bytes.length);
  return Buffer.concat([size, bytes]);
};

function runInV8(input) {
  let memory, at = 0;
  const output = [], errors = [];
  const view = () => new DataView(memory.buffer);
  const buffers = (pointer, count) => Array.from({ length: count }, (_, i) =>
    new Uint8Array(memory.buffer, view().getUint32(pointer + 8 * i, true), view().getUint32(pointer + 8 * i + 4, true)));
  const system = {
    proc_exit(code) { throw Object.assign(new Error(`exit ${code}`), { code }); },
    fd_close: () => 0,
    fd_seek: () => 70,
    fd_read(_file, pointer, count, size) {
      const start = at;
      for (const buffer of buffers(pointer, count)) {
        const part = input.subarray(at, at + buffer.length);
        buffer.set(part);
        at += part.length;
      }
      view().setUint32(size, at - start, true);
      return 0;
    },
    fd_write(file, pointer, count, size) {
      let total = 0;
      for (const buffer of buffers(pointer, count)) {
        (file === 2 ? errors : output).push(Buffer.from(buffer));
        total += buffer.length;
      }
      view().setUint32(size, total, true);
      return 0;
    },
    fd_fdstat_get(_file, pointer) {
      new Uint8Array(memory.buffer, pointer, 24).fill(0)[0] = 2;
      return 0;
    },
    clock_time_get(_clock, _precision, pointer) {
      view().setBigUint64(pointer, BigInt(Math.round(performance.now() * 1e6)), true);
      return 0;
    },
    environ_sizes_get(count, size) {
      view().setUint32(count, 0, true);
      view().setUint32(size, 0, true);
      return 0;
    },
    environ_get: () => 0,
    random_get(pointer, length) {
      new Uint8Array(memory.buffer, pointer, length).fill(0);
      return 0;
    },
  };
  const instance = new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync(file)), { wasi_snapshot_preview1: system });
  memory = instance.exports.memory;
  let problem = "";
  try { instance.exports._start(); } catch (error) { if (error.code !== 0) problem = String(error.message ?? error); }
  return { output: Buffer.concat(output), size: memory.buffer.byteLength, problem: problem && `${problem} ${Buffer.concat(errors)}` };
}

function runInWasmtime(input) {
  const ran = spawnSync("wasmtime", ["run", "-W", "exceptions,function-references,gc,max-wasm-stack=8388608", file], { input, maxBuffer: 1 << 26 });
  return { output: ran.stdout, problem: ran.status === 0 ? "" : `status ${ran.status} ${ran.stderr}` };
}

function answersOf(queries) {
  const input = Buffer.concat([...queries.flatMap(([, options, query]) => [sized(options), sized(query)]), sized("")]);
  const { output, problem } = (inWasmtime ? runInWasmtime : runInV8)(input);
  const answers = [];
  for (let at = 0; at + 4 <= output.length;) {
    const size = output.readUInt32BE(at);
    answers.push(output.subarray(at + 4, at + 4 + size).toString());
    at += 4 + size;
  }
  return { answers, problem };
}

const usual = isZ3 ? "-in -smt2" : "--produce-models --full-saturate-quant";
const numbers = Array.from({ length: 20 }, (_, i) => `x${i + 1}`);
// 10000 overflow the stack of V8.
const deep = 5000;
const hard = "(declare-const a Int) (declare-const b Int) (assert (> a 1)) (assert (> b 1)) (assert (= (* a b) 1000000016000000063)) (check-sat)";
const bits64 = "(set-logic QF_BV) (declare-const a (_ BitVec 64)) (declare-const b (_ BitVec 64)) (assert (= (bvmul a b) #x00000000DEADBEEF))" +
  " (assert (bvugt a #x0000000000000001)) (assert (bvugt b #x0000000000000001)) (check-sat)";

// What an answer has to be: its lines that are not empty, or a pattern.
const suites = {
  core: [
    ["sat", usual, "(set-logic ALL) (declare-const x Int) (assert (> x 0)) (check-sat)", ["sat"]],
    ["unsat", usual, "(set-logic ALL) (assert false) (check-sat)", ["unsat"]],
    ["two contradicting assertions", usual, "(set-logic ALL) (declare-const x Int) (assert (> x 0)) (assert (< x 0)) (check-sat)", ["unsat"]],
    ["integers and a model", usual, "(set-logic QF_LIA) (declare-const x Int) (declare-const y Int) (assert (= (+ x y) 10)) (assert (= (- x y) 4)) (check-sat) (get-value (x y))",
      /^sat\s+\(\(x 7\)\s*\(y 3\)\)\s*$/],
    ["32 bits", usual, "(set-logic QF_BV) (declare-const x (_ BitVec 32)) (assert (= (bvadd x #x00000001) #x00000000)) (check-sat) (get-value (x))", /^sat\s+\(\(x (#xffffffff|#b1{32})\)\)\s*$/],
    ["a quantifier", usual, "(set-logic ALL) (declare-fun f (Int) Int) (assert (forall ((x Int)) (> (f x) x))) (assert (< (f 3) 2)) (check-sat)", ["unsat"]],
    ["20 numbers", usual, `(set-logic QF_LIA) ${numbers.map((x) => `(declare-const ${x} Int) (assert (<= 0 ${x} 100))`).join(" ")} (assert (< ${numbers.join(" ")})) (assert (= (+ x1 x20) 50)) (check-sat)`, ["sat"]],
    ["64-bit multiplication", usual, bits64, ["sat"]],
    ["arrays", usual, "(set-logic QF_ABV) (declare-const a (Array (_ BitVec 32) (_ BitVec 8))) (declare-const i (_ BitVec 32)) (declare-const j (_ BitVec 32)) (assert (= i j)) (assert (not (= (select a i) (select a j)))) (check-sat)", ["unsat"]],
    ["arrays with a write", usual, "(set-logic QF_ABV) (declare-const a (Array (_ BitVec 32) (_ BitVec 8))) (declare-const i (_ BitVec 32)) (declare-const j (_ BitVec 32)) (assert (not (= i j))) (assert (= (select a i) #x41)) (assert (= (select a j) #x42)) (assert (= (select (store a i #x43) j) #x42)) (check-sat)", ["sat"]],
    ["the same name again", usual, "(set-logic ALL) (declare-const x Int) (assert (= x 42)) (check-sat)", ["sat"]],
    ["strings", usual, "(set-logic ALL) (declare-const s String) (assert (= (str.len s) 3)) (assert (str.in_re s (re.+ (re.range \"a\" \"a\")))) (check-sat) (get-value (s))", /^sat\s+\(\(s "aaa"\)\)\s*$/],
    ["push and pop", isZ3 ? usual : `${usual} --incremental`, "(set-logic QF_LIA) (declare-const x Int) (push 1) (assert (< x x)) (check-sat) (pop 1) (check-sat)", ["unsat", "sat"]],
    ["a deep term", usual, `(set-logic QF_LIA) (declare-const x Int) (assert (> ${"(+ 1 ".repeat(deep)}x${")".repeat(deep)} 0)) (check-sat)`, ["sat"]],
  ],
  options: [
    ["no options", " ", "(set-logic ALL) (declare-const x Int) (assert (> x 0)) (check-sat)", ["sat"]],
    ["a time limit", isZ3 ? "timeout=1000" : "--tlimit-per=1000 --output-language=smt2", hard, ["unknown"]],
    ["a limit does not stay", usual, bits64, ["sat"]],
    ["a resource limit", isZ3 ? "rlimit=1000" : "--rlimit-per=1000 --output-language=smt2", hard, ["unknown"]],
    ["an option that does not exist", isZ3 ? "--nonsense" : "--nonsense=1", "(check-sat)", /^\(error "/],
    ["a query after a wrong option", usual, "(set-logic ALL) (assert false) (check-sat)", ["unsat"]],
  ],
  errors: [
    ["a name that does not exist", usual, "(set-logic ALL) (assert (> x 0))", /^\(error "/],
    ["text that is not SMT-LIB", usual, "(assert (((", /^\(error "/],
    ["a model that does not exist", usual, "(set-logic ALL) (assert false) (check-sat) (get-model)", /^unsat\s+\(error "/],
    ["a query after errors", usual, "(set-logic ALL) (assert true) (check-sat)", ["sat"]],
  ],
};

// Queries that end with an error, whose memory the server has to free.
const failing = [suites.errors[0], suites.errors[1], suites.options[3], suites.options[4]];

let failures = 0;
console.log(`${file} in ${inWasmtime ? "wasmtime" : "V8"}`);
for (const [suite, queries] of Object.entries(suites)) {
  const start = performance.now();
  const { answers, problem } = answersOf(queries);
  queries.forEach(([name, , , expected], i) => {
    const answer = answers[i];
    const isRight = answer !== undefined && (expected instanceof RegExp ? expected.test(answer)
      : JSON.stringify(answer.split("\n").filter((line) => line.trim())) === JSON.stringify(expected));
    if (!isRight) failures++;
    console.log(`  ${isRight ? "PASS" : "FAIL"}  ${suite}: ${name}${isRight ? "" : `  ${answer === undefined ? "no answer" : JSON.stringify(answer.slice(0, 200))}`}`);
  });
  if (problem) {
    failures++;
    console.log(`  FAIL  ${suite}: the server ended with ${problem}`);
  }
  console.log(`  ${suite}: ${Math.round(performance.now() - start)} ms`);
}
if (!inWasmtime) {
  const after = (times) => runInV8(Buffer.concat([...Array(times)].flatMap(() => failing.flatMap(([, options, query]) => [sized(options), sized(query)])).concat(sized(""))));
  const [few, many] = [after(50), after(500)];
  const isRight = !few.problem && !many.problem && few.size === many.size;
  if (!isRight) failures++;
  console.log(`  ${isRight ? "PASS" : "FAIL"}  memory: the same after 200 and 2000 errors${isRight ? "" : `  ${few.size} ${many.size} ${few.problem}${many.problem}`}`);
}
console.log(failures ? `${failures} failed` : "All passed");
process.exit(failures ? 1 : 0);
