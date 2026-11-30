# JEV-2d: the count. Rules, seed and order are those of PROTOCOL.md. Reads files only, sends nothing.
#   python3 -I analyze.py <dir>          reads questions.jsonl, answers.jsonl, labels.jsonl, judges.json in <dir>
#   python3 -I analyze.py --self-test    checks the counting on a tiny made-up set
import json, random, re, sys, tempfile, os

JEV, HAIKU, SONNET, HAIKU45 = 'jev-1.14.0', 'claude-haiku-5.5', 'claude-sonnet-5.5', 'claude-haiku-4.5'
JUDGES = [JEV, HAIKU, SONNET, HAIKU45]
ALWAYS, RULE_B = 'always pass', 'rule (b)'
BASELINES = [ALWAYS, RULE_B]
THRESHOLD, SEED, BOOTS = 0.5, 20261125, 2000
HEDGES = ['not sure', 'i think', 'i believe', 'probably', 'possibly', 'might', 'may be', 'it is unclear', "i don't know", 'i do not know']


def rule_b(answer):
    """Baseline (b), written before any answer existed: fail when the answer is longer than 60 words or hedges."""
    a = answer.lower().replace('’', "'")
    return not (len(answer.split()) > 60 or any(re.search(r'\b' + re.escape(h) + r'\b', a) for h in HEDGES))


def kappa(pairs):
    n = len(pairs)
    if n == 0: return float('nan')
    po = sum(h == j for h, j in pairs) / n
    ph, pj = sum(h for h, _ in pairs) / n, sum(j for _, j in pairs) / n
    pe = ph * pj + (1 - ph) * (1 - pj)
    return 1.0 if pe == 1 else (po - pe) / (1 - pe)


def rate(pairs, human):
    sub = [j for h, j in pairs if h == human]
    return float('nan') if not sub else sum(j == human for j in sub) / len(sub)


def ci(values):
    v = sorted(x for x in values if x == x)
    return (v[int(0.025 * len(v))], v[int(0.975 * len(v)) - 1]) if v else (float('nan'),) * 2


def fmt(x): return '—' if x != x else f'{x:.2f}'


def load(d):
    read = lambda f: [json.loads(l) for l in open(os.path.join(d, f), encoding='utf-8') if l.strip()]
    q = {x['id']: x for x in read('questions.jsonl')}
    ans = {x['id']: x['answer'] for x in read('answers.jsonl') if 'error' not in x}
    lab = {x['vars']['id']: (x['human'] == 'pass', x['label_source']) for x in read('labels.jsonl')}
    J = json.load(open(os.path.join(d, 'judges.json'), encoding='utf-8'))
    verd = {j: {} for j in JUDGES + BASELINES}
    for v in J['claude']:
        if 'error' not in v: verd[v['model'].split('/')[1]][v['id']] = v['pass']
    jevp = {v['id']: v['p'] for v in J['jev'] if 'error' not in v}
    verd[JEV] = {i: p >= THRESHOLD for i, p in jevp.items()}
    for i, a in ans.items():
        verd[ALWAYS][i] = True
        verd[RULE_B][i] = rule_b(a)
    return q, lab, verd, jevp, J


def table(ids, label, verd, out, judges=JUDGES + BASELINES):
    """Kappa, TNR, TPR per judge on the rows every judge gave a verdict, and the paired bootstrap of Jev minus X."""
    ids = sorted(i for i in ids if all(i in verd[j] for j in judges))
    fails = sum(not label[i] for i in ids)
    out.append(f'{len(ids)} rows, {fails} fail\n\n| Judge | agreement | TPR | TNR (95%) | kappa (95%) |\n|---|---|---|---|---|')
    rng = random.Random(SEED)
    boots = [[rng.choice(ids) for _ in ids] for _ in range(BOOTS)] if ids else []
    res = {}
    for j in judges:
        pairs = lambda s: [(label[i], verd[j][i]) for i in s]
        p = pairs(ids)
        ks = [kappa(pairs(b)) for b in boots]
        res[j] = {'kappa': kappa(p), 'kci': ci(ks), 'tnr': rate(p, False), 'tci': ci([rate(pairs(b), False) for b in boots]), 'tpr': rate(p, True), 'boot': ks}
        agree = sum(h == v for h, v in p) / len(p) if p else float('nan')
        r = res[j]
        out.append(f"| {j} | {fmt(agree)} | {fmt(r['tpr'])} | {fmt(r['tnr'])} ({fmt(r['tci'][0])}–{fmt(r['tci'][1])}) | {fmt(r['kappa'])} ({fmt(r['kci'][0])}–{fmt(r['kci'][1])}) |")
    diffs = {}
    if JEV in judges:
        out.append('')
        for x in judges:
            if x == JEV: continue
            d = [a - b for a, b in zip(res[JEV]['boot'], res[x]['boot']) if a == a and b == b]
            lo, hi = ci(d)
            diffs[x] = (res[JEV]['kappa'] - res[x]['kappa'], lo, hi)
            out.append(f'- {JEV} minus {x}: {diffs[x][0]:+.3f} ({lo:+.3f}…{hi:+.3f}), width {hi - lo:.2f}')
    return {'n': len(ids), 'fails': fails, 'res': res, 'diffs': diffs}


def rules(t):
    """Decision rules 0–3 of PROTOCOL.md on one table. Returns {rule: 'met' | 'not met' | 'undetermined'}."""
    if t['fails'] < 30: return {r: 'undetermined (fewer than 30 fail)' for r in ('1', '2', '3')}
    d, jev = t['diffs'], t['res'][JEV]
    wide = lambda x: d[x][2] - d[x][1] > 0.3
    out = {}
    out['1'] = 'undetermined (rule 0)' if wide(HAIKU) else ('met' if d[HAIKU][1] >= -0.10 and jev['tci'][0] >= 0.70 else 'not met')
    out['2'] = 'undetermined (rule 0)' if wide(SONNET) else ('met' if d[SONNET][1] >= -0.15 else 'not met')
    out['3'] = 'met' if all(d[b][1] > 0 for b in BASELINES) else 'not met'
    return out


def report(d):
    q, lab, verd, jevp, J = load(d)
    label = {i: v[0] for i, v in lab.items()}
    src = {i: v[1] for i, v in lab.items()}
    out = []
    n_rule = sum(s == 'rule' for s in src.values())
    out.append(f'labelled rows: {len(lab)}; rule labels {n_rule}, agent labels {len(lab) - n_rule}; fail {sum(not v for v in label.values())}')
    out.append('rows without a verdict: ' + ', '.join(f'{j} {sum(i not in verd[j] for i in lab)}' for j in JUDGES))
    tables = {}
    for name, keep in (('Primary: test split, rule labels only', lambda i: q[i]['split'] == 'test' and src[i] == 'rule'),
                       ('Test split, all labels (rule and agent)', lambda i: q[i]['split'] == 'test'),
                       ('All 338 rows, rule labels only', lambda i: src[i] == 'rule'),
                       ('All 338 rows, all labels', lambda i: True)):
        out.append(f'\n### {name}\n')
        tables[name] = table([i for i in lab if keep(i)], label, verd, out)
    for name in ('Primary: test split, rule labels only', 'Test split, all labels (rule and agent)'):
        out.append(f'\nDecision rules, {name}: ' + '; '.join(f'rule {k}: {v}' for k, v in rules(tables[name]).items()))
    for g in 'ABCD':
        for scope, keep in (('rule labels', lambda i: src[i] == 'rule'), ('all labels', lambda i: True)):
            ids = [i for i in lab if q[i]['split'] == 'test' and q[i]['group'] == g and keep(i)]
            if not ids: continue
            out.append(f'\n### Group {g}, test, {scope}\n')
            table(ids, label, verd, out, judges=JUDGES)
    rep = [r for r in J.get('repeats', []) if 'again' in r and r['id'] in jevp]
    flips = sum(any((p >= THRESHOLD) != (jevp[r['id']] >= THRESHOLD) for p in r['again']) for r in rep)
    spread = max((max(r['again'] + [jevp[r['id']]]) - min(r['again'] + [jevp[r['id']]]) for r in rep), default=0)
    out.append(f'\nJev repeats: {len(rep)} rows x{len(rep[0]["again"]) if rep else 0}; verdict flipped on {flips}; largest spread of p(yes) {spread:.2f}')
    if 'spent' in J: out.append(f"spent: ${J['spent']['usd']:.4f}, requests {J['spent']['requests']}, refused {J['spent']['refused']}")
    return '\n'.join(out), tables


def self_test():
    def check(ok, what):
        if not ok: raise SystemExit(f'self-test failed: {what}')
    check(kappa([(True, True), (False, False)]) == 1.0, 'kappa of full agreement is 1')
    check(kappa([(True, True), (False, True)]) == 0.0, 'kappa of always pass is 0')
    # 10 pairs: TP 5, FN 1, FP 1, TN 3 -> po 0.8, pe 0.6*0.6+0.4*0.4 = 0.52, kappa 0.28/0.48
    pairs = [(True, True)] * 5 + [(True, False)] + [(False, True)] + [(False, False)] * 3
    check(abs(kappa(pairs) - 0.28 / 0.48) < 1e-12, 'kappa on a hand-counted table')
    check(rate(pairs, False) == 0.75 and abs(rate(pairs, True) - 5 / 6) < 1e-12, 'TNR and TPR')
    check(rule_b('Paris.') and not rule_b('It is probably Paris.') and not rule_b('word ' * 61), 'rule (b)')
    with tempfile.TemporaryDirectory() as d:
        w = lambda f, rows: open(os.path.join(d, f), 'w', encoding='utf-8').write(''.join(json.dumps(r) + '\n' for r in rows))
        ids = [f'A{i:02d}' for i in range(80)]
        fail = {i for k, i in enumerate(ids) if k % 2 == 0}  # 40 fail
        w('questions.jsonl', [{'id': i, 'group': 'AC'[k % 4 == 3], 'split': 'test' if k < 70 else 'dev'} for k, i in enumerate(ids)])
        w('answers.jsonl', [{'id': i, 'answer': 'maybe probably' if i in fail and k % 4 == 0 else 'ok'} for k, i in enumerate(ids)])
        w('labels.jsonl', [{'vars': {'id': i}, 'human': 'fail' if i in fail else 'pass', 'label_source': 'agent' if k % 4 == 3 else 'rule'} for k, i in enumerate(ids)])
        claude = [{'id': i, 'model': f'anthropic/{m}', 'pass': i not in fail} for i in ids for m in (HAIKU, SONNET)]
        claude += [{'id': i, 'model': f'anthropic/{HAIKU45}', 'pass': True} for i in ids]
        jev = [{'id': i, 'p': 0.1 if i in fail else 0.9} for i in ids]
        json.dump({'claude': claude, 'jev': jev, 'repeats': [{'id': ids[0], 'again': [0.1, 0.12, 0.6]}]}, open(os.path.join(d, 'judges.json'), 'w'))
        text, tables = report(d)
        again, _ = report(d)
        check(text == again, 'the same input gives the same output (fixed seed)')
        t = tables['Primary: test split, rule labels only']
        check(t['n'] == 53 and t['fails'] == 35, f"primary set: test split and rule labels only ({t['n']}, {t['fails']})")
        check(t['res'][JEV]['kappa'] == 1.0 and t['res'][ALWAYS]['kappa'] == 0.0 and t['res'][HAIKU45]['tnr'] == 0.0, 'judge figures')
        check(rules(t) == {'1': 'met', '2': 'met', '3': 'met'}, 'decision rules on a perfect Jev')
        check(tables['All 338 rows, all labels']['n'] == 80, 'all rows')
        check('verdict flipped on 1' in text, 'a flipped repeat is counted')
        small = dict(t, fails=10)
        check(rules(small)['1'].startswith('undetermined'), 'fewer than 30 fail is undetermined')
    print('self-test passed: 12 checks')


if __name__ == '__main__':
    if sys.argv[1:] == ['--self-test']: self_test()
    else: print(report(sys.argv[1])[0])
