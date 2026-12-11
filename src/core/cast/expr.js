// A tiny arithmetic expression language for cast files (body formulas, postures, formula steps).
// Numbers, names, + - * / ^, parentheses, min(a, b, ...), max(a, b, ...). Parsed by hand into a
// small tree; never eval'd, so a cast can never run code.

const TOKEN_RE = /\s*(?:(\d+(?:\.\d+)?(?:e[+-]?\d+)?)|([A-Za-z_][A-Za-z0-9_]*)|(\*\*|[-+*/^(),]))/y;
const FUNCS = { min: Math.min, max: Math.max };

/**
 * Parse an expression.
 * @param {string} text
 * @returns {{ ok: true, tree: object, names: string[] } | { ok: false, error: string }}
 */
export function parseExpr(text) {
    const src = String(text ?? '');
    const tokens = [];
    TOKEN_RE.lastIndex = 0;
    let pos = 0;
    while (pos < src.length) {
        if (/^\s*$/.test(src.slice(pos))) break;
        TOKEN_RE.lastIndex = pos;
        const m = TOKEN_RE.exec(src);
        if (!m) return { ok: false, error: `I can't read "${src.slice(pos).trim().slice(0, 20)}" in the formula "${src}".` };
        if (m[1] !== undefined) tokens.push({ t: 'num', v: Number(m[1]) });
        else if (m[2] !== undefined) tokens.push({ t: 'name', v: m[2] });
        else tokens.push({ t: 'op', v: m[3] === '**' ? '^' : m[3] });
        pos = TOKEN_RE.lastIndex;
    }
    if (!tokens.length) return { ok: false, error: 'The formula is empty.' };
    let i = 0;
    const names = new Set();
    const peek = () => tokens[i];
    const take = (v) => {
        const t = tokens[i];
        if (t && t.t === 'op' && t.v === v) { i++; return true; }
        return false;
    };
    function primary() {
        const t = tokens[i++];
        if (!t) throw new Error('it ends too early');
        if (t.t === 'num') return { k: 'num', v: t.v };
        if (t.t === 'name') {
            const lower = t.v.toLowerCase();
            if (Object.hasOwn(FUNCS, lower) && peek()?.v === '(') {
                i++;
                const args = [];
                if (!take(')')) {
                    do { args.push(additive()); } while (take(','));
                    if (!take(')')) throw new Error(`${lower}( is missing its closing bracket`);
                }
                if (!args.length) throw new Error(`${lower}() needs at least one value`);
                return { k: 'fn', f: lower, args };
            }
            const name = t.v.toLowerCase();
            names.add(name);
            return { k: 'name', v: name };
        }
        if (t.v === '(') {
            const e = additive();
            if (!take(')')) throw new Error('a bracket is not closed');
            return e;
        }
        if (t.v === '-') return { k: 'neg', a: unary() };
        if (t.v === '+') return unary();
        throw new Error(`"${t.v}" is in the wrong place`);
    }
    function unary() {
        return primary();
    }
    function power() {
        const base = unary();
        if (take('^')) return { k: 'op', o: '^', a: base, b: power() };
        return base;
    }
    function multiplicative() {
        let a = power();
        for (;;) {
            if (take('*')) a = { k: 'op', o: '*', a, b: power() };
            else if (take('/')) a = { k: 'op', o: '/', a, b: power() };
            else return a;
        }
    }
    function additive() {
        let a = multiplicative();
        for (;;) {
            if (take('+')) a = { k: 'op', o: '+', a, b: multiplicative() };
            else if (take('-')) a = { k: 'op', o: '-', a, b: multiplicative() };
            else return a;
        }
    }
    try {
        const tree = additive();
        if (i < tokens.length) throw new Error(`"${tokens[i].v}" is in the wrong place`);
        return { ok: true, tree, names: [...names] };
    } catch (e) {
        return { ok: false, error: `The formula "${src}" can't be read: ${e.message}.` };
    }
}

/**
 * Evaluate a parsed tree. Unknown names make the result NaN (the caller reports it).
 * @param {object} tree
 * @param {(name: string) => number|undefined} lookup
 */
export function evalExpr(tree, lookup) {
    switch (tree.k) {
        case 'num': return tree.v;
        case 'name': {
            const v = lookup(tree.v);
            return typeof v === 'number' ? v : NaN;
        }
        case 'neg': return -evalExpr(tree.a, lookup);
        case 'fn': return FUNCS[tree.f](...tree.args.map(a => evalExpr(a, lookup)));
        case 'op': {
            const a = evalExpr(tree.a, lookup);
            const b = evalExpr(tree.b, lookup);
            switch (tree.o) {
                case '+': return a + b;
                case '-': return a - b;
                case '*': return a * b;
                case '/': return b === 0 ? NaN : a / b;
                case '^': return a ** b;
            }
        }
    }
    return NaN;
}

/** Parse and cache by text. */
const cache = new Map();
export function compileExpr(text) {
    const key = String(text);
    let c = cache.get(key);
    if (!c) {
        c = parseExpr(key);
        if (cache.size > 5000) cache.clear();
        cache.set(key, c);
    }
    return c;
}
