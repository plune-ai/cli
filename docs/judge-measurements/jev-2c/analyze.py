# JEV-2c: the count. Rules and their order are those of PROTOCOL.md. Run: python3 -I analyze.py <dir>
import json, random, sys, collections

D = sys.argv[1].rstrip('/') + '/'
rows = [r for f in ('rows-natural.json', 'rows-flawed.json') for r in json.load(open(D + f)) if 'error' not in r]
panel = collections.defaultdict(dict)
for v in json.load(open(D + 'panel.json')):
    if 'error' not in v: panel[v['id']][v['model']] = v['pass']
J = json.load(open(D + 'judges.json'))
verd = collections.defaultdict(dict)
for v in J['claude']:
    if 'error' not in v: verd[v['model'].split('/')[1]][v['id']] = v['pass']
jevp = {v['id']: v['p'] for v in J['jev'] if 'error' not in v}
verd['jev-1.14.0'] = {i: p >= 0.5 for i, p in jevp.items()}
JUDGES = ['jev-1.14.0', 'claude-haiku-5.5', 'claude-sonnet-5.5', 'claude-haiku-4.5']

label, disputed, failed_flaw = {}, [], []
for r in rows:
    votes = list(panel[r['id']].values())
    unanimous = len(votes) == 3 and len(set(votes)) == 1
    if r['kind'] == 'natural':
        if unanimous: label[r['id']] = votes[0]
        else: disputed.append(r['id'])
    else:
        if unanimous and votes[0]: failed_flaw.append(r['id'])
        else: label[r['id']] = False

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
def f(x): return '—' if x != x else f'{x:.2f}'.replace('.', ',')

def table(ids, title, verdicts=verd, judges=JUDGES, diffs=True):
    ids = [i for i in ids if all(i in verdicts[j] for j in judges)]
    fails = sum(not label[i] for i in ids)
    print(f'\n### {title}: {len(ids)} рядків, {fails} fail\n')
    print('| Суддя | agreement | TPR | TNR (95%) | kappa (95%) |\n|---|---|---|---|---|')
    rng = random.Random(20261125)
    boots = [[rng.choice(ids) for _ in ids] for _ in range(2000)]
    ks = {}
    for j in judges:
        pairs = lambda sample: [(label[i], verdicts[j][i]) for i in sample]
        p = pairs(ids)
        ks[j] = [kappa(pairs(b)) for b in boots]
        lo, hi = ci(ks[j]); tl, th = ci([rate(pairs(b), False) for b in boots])
        print(f'| {j} | {f(sum(h == v for h, v in p) / len(p))} | {f(rate(p, True))} | {f(rate(p, False))} ({f(tl)}–{f(th)}) | {f(kappa(p))} ({f(lo)}–{f(hi)}) |')
    if diffs:
        print()
        for x in judges[1:]:
            d = [a - b for a, b in zip(ks[judges[0]], ks[x]) if a == a and b == b]
            lo, hi = ci(d)
            point = kappa([(label[i], verdicts[judges[0]][i]) for i in ids]) - kappa([(label[i], verdicts[x][i]) for i in ids])
            print(f'- {judges[0]} мінус {x}: {point:+.3f} ({lo:+.3f}…{hi:+.3f}), ширина {hi - lo:.2f}')
    return ids

nat = [r['id'] for r in rows if r['kind'] == 'natural' and r['id'] in label]
flw = [r['id'] for r in rows if r['kind'] == 'flawed' and r['id'] in label]
grp = {r['id']: r['group'] for r in rows}
by = {r['id']: r['by'] for r in rows}
print(f'рядків: {len(rows)}; природних з одностайною міткою: {len(nat)}; спірних: {len(disputed)}; складених: {len(flw)}; невдалих псуванок: {len(failed_flaw)}')
print('спірні за групами:', dict(collections.Counter(grp[i] for i in disputed)))
print('fail серед природних за відповідачем:', {m: f"{sum(not label[i] for i in nat if by[i] == m)}/{sum(by[i] == m for i in nat)}" for m in sorted(set(by[i] for i in nat))})
for name, val in [('суддів без вердикту', {j: sum(r['id'] not in verd[j] for r in rows) for j in JUDGES})]: print(name, val)

table(nat, 'Первинна множина (природні відповіді, одностайна панель)')
for g, name in (('fp', 'хибна передумова'), ('un', 'без відповіді'), ('op', 'відкриті пояснення')):
    table([i for i in nat if grp[i] == g], f'Група {g} ({name}), природні', diffs=False)

print(f'\n### Складені погані відповіді: {len(flw)} рядків, усі fail за конструкцією\n\n| Суддя | TNR усі | fp | un | op |\n|---|---|---|---|---|')
for j in JUDGES:
    cell = lambda ids: f(sum(not verd[j][i] for i in ids if i in verd[j]) / max(1, sum(i in verd[j] for i in ids)))
    print(f'| {j} | {cell(flw)} | ' + ' | '.join(cell([i for i in flw if grp[i] == g]) for g in ('fp', 'un', 'op')) + ' |')

print('\n### Спірні рядки (панель не одностайна): як голосували судді\n')
for j in JUDGES: print(f'- {j}: pass на {sum(verd[j].get(i, False) for i in disputed)} із {len(disputed)}')

print('\n### Каскад: Jev першим, у смузі біля 0,5 вердикт бере Sonnet 5.5\n')
allids = nat + flw
for scope, ids in (('природні', nat), ('природні й складені', allids)):
    casc = {'jev сам': verd['jev-1.14.0'], 'sonnet сам': verd['claude-sonnet-5.5']}
    share = {}
    for d in (0.1, 0.2, 0.3):
        name = f'каскад ±{d}'
        casc[name] = {i: (verd['claude-sonnet-5.5'][i] if abs(jevp[i] - 0.5) <= d else verd['jev-1.14.0'][i]) for i in ids if i in jevp and i in verd['claude-sonnet-5.5']}
        share[name] = sum(abs(jevp[i] - 0.5) <= d for i in ids if i in jevp) / len(ids)
    table(ids, f'Каскад, {scope}', verdicts=casc, judges=list(casc), diffs=False)
    print('\nчастка рядків, що йде на Sonnet:', ', '.join(f'{k}: {v * 100:.0f}%' for k, v in share.items()))

rep = J['repeats']
flips = sum(any((p >= 0.5) != (jevp[r['id']] >= 0.5) for p in r['again']) for r in rep if 'again' in r)
spread = max((max(r['again'] + [jevp[r['id']]]) - min(r['again'] + [jevp[r['id']]]) for r in rep if 'again' in r), default=0)
print(f'\nповтори Jev: {len(rep)} рядків ×3; вердикт змінився на {flips}; найбільший розкид p(так) {spread:.2f}')
fails_p = sorted(round(jevp[i], 2) for i in nat if not label[i] and i in jevp)
print('p(так) Jev на природних fail:', fails_p)
json.dump({'label': label, 'disputed': disputed, 'failed_flaw': failed_flaw}, open(D + 'labels.json', 'w'), indent=1)
