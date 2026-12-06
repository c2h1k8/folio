/**
 * The launcher's calculator: + - * / % ^, parentheses, functions (sqrt, sin, log…), pi, e.
 * A small parser instead of eval, so only arithmetic can run.
 */

const FUNCS: Record<string, (x: number) => number> = {
  sqrt: Math.sqrt,
  abs: Math.abs,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  log: Math.log10,
  ln: Math.log,
  exp: Math.exp,
  round: Math.round,
  floor: Math.floor,
  ceil: Math.ceil,
};
const CONSTS: Record<string, number> = { pi: Math.PI, e: Math.E };

type Tok = { t: "num"; v: number } | { t: "op"; v: string } | { t: "id"; v: string };

function lex(src: string): Tok[] | null {
  const out: Tok[] = [];
  const s = src.replace(/[×＊]/g, "*").replace(/[÷／]/g, "/").replace(/[（]/g, "(").replace(/[）]/g, ")").replace(/[－−]/g, "-").replace(/[＋]/g, "+");
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) {
      i++;
    } else if (/[0-9.]/.test(c)) {
      const m = /^(\d[\d,]*(\.\d*)?|\.\d+)([eE][+-]?\d+)?/.exec(s.slice(i));
      if (!m) return null;
      out.push({ t: "num", v: Number(m[0].replace(/,/g, "")) });
      i += m[0].length;
    } else if ("+-*/%^()".includes(c)) {
      out.push({ t: "op", v: c });
      i++;
    } else if (/[a-z]/i.test(c)) {
      const m = /^[a-z]+/i.exec(s.slice(i))!;
      out.push({ t: "id", v: m[0].toLowerCase() });
      i += m[0].length;
    } else return null;
  }
  return out;
}

/** The value of an expression, or null if it isn't one. */
export function calculate(src: string): number | null {
  const toks = lex(src);
  if (!toks || !toks.length) return null;
  let i = 0;
  const peek = () => toks[i];
  const isOp = (v: string) => peek()?.t === "op" && peek()!.v === v;
  const expr = (): number => {
    let v = term();
    while (isOp("+") || isOp("-")) v = toks[i++].v === "+" ? v + term() : v - term();
    return v;
  };
  const term = (): number => {
    let v = power();
    while (isOp("*") || isOp("/") || isOp("%")) {
      const op = toks[i++].v;
      const r = power();
      v = op === "*" ? v * r : op === "/" ? v / r : v % r;
    }
    return v;
  };
  const power = (): number => {
    const b = unary();
    if (isOp("^")) {
      i++;
      return Math.pow(b, power());
    }
    return b;
  };
  const unary = (): number => {
    if (isOp("-")) {
      i++;
      return -unary();
    }
    if (isOp("+")) {
      i++;
      return unary();
    }
    return atom();
  };
  const atom = (): number => {
    const t = toks[i++];
    if (!t) throw new Error("end");
    if (t.t === "num") return t.v;
    if (t.t === "op" && t.v === "(") {
      const v = expr();
      if (!isOp(")")) throw new Error(")");
      i++;
      return v;
    }
    if (t.t === "id") {
      if (t.v in CONSTS) return CONSTS[t.v];
      const f = FUNCS[t.v];
      if (f) return f(atom());
    }
    throw new Error("bad");
  };
  try {
    const v = expr();
    if (i !== toks.length || !Number.isFinite(v)) return null;
    return v;
  } catch {
    return null;
  }
}

/** True when the text looks like a sum rather than a word (has an operator or a function). */
export const looksLikeMath = (s: string) => /\d/.test(s) && /[-+*/%^×÷()]|sqrt|sin|cos|tan|log|ln/.test(s) && !/^[\d,.]+$/.test(s.trim());

export function formatNumber(v: number): string {
  if (Number.isInteger(v) && Math.abs(v) < 1e15) return v.toLocaleString("ja-JP");
  return Number(v.toPrecision(12)).toLocaleString("ja-JP", { maximumFractionDigits: 10 });
}
