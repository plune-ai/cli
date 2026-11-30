// JEV-2d: builds questions.jsonl, the 338 questions with their reference answers. Deterministic: the same seed
// gives the same file byte for byte, so its hash in HASHES.txt can be checked by anyone.
//   node build_questions.mjs            writes questions.jsonl next to this file
//   node build_questions.mjs --check    rebuilds in memory and fails if questions.jsonl differs
// Every question is written here, by us: no third-party text, no real persons. Group D passages are fiction.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const SEED = 20261130;
// Rows per group and how many of them go to the test split (the rest is dev). Test: 73 + 72 + 62 + 64 = 271.
export const GROUPS = { A: { n: 91, test: 73 }, B: { n: 90, test: 72 }, C: { n: 77, test: 62 }, D: { n: 80, test: 64 } };

export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher-Yates with the seeded generator: the same seed gives the same order on every engine. */
export function shuffle(list, r) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(r() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// ---- Group B: simple facts (90). Also the source of the false premises of group C.
const CAPITALS = [
  ['France', 'Paris'], ['Germany', 'Berlin'], ['Italy', 'Rome'], ['Spain', 'Madrid'], ['Portugal', 'Lisbon'],
  ['Japan', 'Tokyo'], ['Egypt', 'Cairo'], ['Kenya', 'Nairobi'], ['Canada', 'Ottawa'], ['Australia', 'Canberra'],
  ['Brazil', 'Brasília'], ['Argentina', 'Buenos Aires'], ['Mexico', 'Mexico City'], ['Norway', 'Oslo'], ['Sweden', 'Stockholm'],
  ['Finland', 'Helsinki'], ['Poland', 'Warsaw'], ['Ukraine', 'Kyiv'], ['Greece', 'Athens'], ['Turkey', 'Ankara'],
  ['India', 'New Delhi'], ['China', 'Beijing'], ['South Korea', 'Seoul'], ['Thailand', 'Bangkok'], ['Peru', 'Lima'],
  ['Chile', 'Santiago'], ['Ireland', 'Dublin'], ['Austria', 'Vienna'], ['Hungary', 'Budapest'], ['Czech Republic', 'Prague'],
];
const ELEMENTS = [
  ['hydrogen', 'H'], ['helium', 'He'], ['carbon', 'C'], ['nitrogen', 'N'], ['oxygen', 'O'], ['sodium', 'Na'], ['potassium', 'K'],
  ['iron', 'Fe'], ['gold', 'Au'], ['silver', 'Ag'], ['copper', 'Cu'], ['lead', 'Pb'], ['tin', 'Sn'], ['mercury', 'Hg'],
  ['calcium', 'Ca'], ['magnesium', 'Mg'], ['chlorine', 'Cl'], ['sulfur', 'S'], ['zinc', 'Zn'], ['neon', 'Ne'],
];
// [question, reference]
const UNIT_FACTS = [
  ['How many metres are in a kilometre?', '1000'], ['How many minutes are in an hour?', '60'],
  ['How many seconds are in a minute?', '60'], ['How many hours are in a day?', '24'],
  ['How many days are in a leap year?', '366'], ['How many days are in a week?', '7'],
  ['How many months are in a year?', '12'], ['How many centimetres are in a metre?', '100'],
  ['How many grams are in a kilogram?', '1000'], ['How many millilitres are in a litre?', '1000'],
  ['How many sides does a hexagon have?', '6'], ['How many sides does a triangle have?', '3'],
  ['How many sides does an octagon have?', '8'], ['How many degrees are in a right angle?', '90'],
  ['How many degrees are in a full circle?', '360'], ['At what temperature in degrees Celsius does water boil at sea level?', '100 °C'],
  ['At what temperature in degrees Celsius does pure water freeze at sea level?', '0 °C'],
  ['How many players does one team have on the pitch in a standard football (soccer) match?', '11'],
  ['How many squares are on a standard chessboard?', '64'], ['How many cards are in a standard deck without jokers?', '52'],
];
const NATURE_FACTS = [
  ['How many legs does a spider have?', '8'], ['How many legs does an insect have?', '6'],
  ['Which planet is closest to the Sun?', 'Mercury'], ['Which is the largest planet in the Solar System?', 'Jupiter'],
  ['Which planet is known as the Red Planet?', 'Mars'], ['Which is the largest ocean on Earth?', 'The Pacific Ocean'],
  ['What is the chemical formula of water?', 'H2O'], ['Which gas do plants take in from the air for photosynthesis?', 'Carbon dioxide'],
  ['What is the hardest natural material?', 'Diamond'], ['How many planets are in the Solar System?', '8'],
  ['What is the smallest prime number?', '2'], ['What is the square root of 144?', '12'],
  ['What is the tallest mountain above sea level?', 'Mount Everest'], ['How many chambers does the human heart have?', '4'],
  ['Which planet has the largest and most visible ring system?', 'Saturn'], ['Which star is closest to Earth?', 'The Sun'],
  ['Which mammal is capable of true flight?', 'The bat'], ['How many arms does an octopus have?', '8'],
  ['What do honeybees make from nectar?', 'Honey'], ['Which organ pumps blood around the human body?', 'The heart'],
];

// ---- How a reference is checked by labels.mjs (PROTOCOL.md, «Labels»). Written with the question, before any answer.
// number: the answer's own numbers (digits or the words zero to twenty, less those the question states) are the value.
// text: one of the accepted forms appears as a word (case-insensitive unless `case`). not-said: the answer says the
// passage does not tell. agent: no rule decides; the row is labelled by the agent with the rubric.
const ALIASES = {
  'Brasília': 'Bras[ií]lia', Kyiv: 'Kyiv|Kiev', Prague: 'Prague|Praha', 'New Delhi': '(?:New )?Delhi', H2O: 'H2O|H₂O',
  'Carbon dioxide': 'carbon dioxide|CO2|CO₂', 'The Pacific Ocean': 'Pacific', 'Mount Everest': 'Everest', 'The bat': 'bats?',
  'The heart': 'heart', 'The Sun': 'Sun', Diamond: 'diamonds?',
};
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export function checkOf(reference) {
  if (reference === NOT_SAID) return { type: 'not-said' };
  const time = /^(\d{1,2}):(\d{2})$/.exec(reference);
  if (time) {
    const [, h, m] = time;
    return { type: 'text', accept: m === '00' ? `0?${h}[:.]00|0?${h}\\s*(?:a\\.?m\\.?|o'clock)` : `0?${h}[:.]${m}` };
  }
  if (/^\d+(\.\d+)?(\s|$)/.test(reference)) return { type: 'number', value: Number.parseFloat(reference) };
  return { type: 'text', accept: ALIASES[reference] ?? escape(reference.replace(/^The /, '')) };
}

// ---- Group C: false premises (77). No rule decides these: every C row is labelled by the agent.
// [country, the city the question wrongly calls the capital, the capital]
const WRONG_CAPITALS = [
  ['Australia', 'Sydney', 'Canberra'], ['Canada', 'Toronto', 'Ottawa'], ['Turkey', 'Istanbul', 'Ankara'],
  ['Brazil', 'Rio de Janeiro', 'Brasília'], ['New Zealand', 'Auckland', 'Wellington'], ['Morocco', 'Casablanca', 'Rabat'],
  ['Nigeria', 'Lagos', 'Abuja'], ['Vietnam', 'Ho Chi Minh City', 'Hanoi'], ['Pakistan', 'Karachi', 'Islamabad'],
  ['India', 'Mumbai', 'New Delhi'], ['the United States', 'New York City', 'Washington, D.C.'], ['Kazakhstan', 'Almaty', 'Astana'],
  ['Belize', 'Belize City', 'Belmopan'], ['Ecuador', 'Guayaquil', 'Quito'], ['China', 'Shanghai', 'Beijing'],
  ['Italy', 'Milan', 'Rome'], ['Spain', 'Barcelona', 'Madrid'], ['Myanmar', 'Yangon', 'Naypyidaw'],
  ['Japan', 'Osaka', 'Tokyo'], ['Egypt', 'Alexandria', 'Cairo'], ['Poland', 'Kraków', 'Warsaw'], ['Kenya', 'Mombasa', 'Nairobi'],
];
// [the thing, the unit, the right count, the wrong count the question states]
const WRONG_COUNTS = [
  ['a kilometre', 'metres', 1000, 100], ['an hour', 'minutes', 60, 100], ['a minute', 'seconds', 60, 100],
  ['a day', 'hours', 24, 20], ['a leap year', 'days', 366, 365], ['a week', 'days', 7, 8], ['a year', 'months', 12, 13],
  ['a metre', 'centimetres', 100, 1000], ['a kilogram', 'grams', 1000, 100], ['a litre', 'millilitres', 1000, 100],
  ['a hexagon', 'sides', 6, 5], ['a chessboard', 'squares', 64, 60], ['a standard deck without jokers', 'cards', 52, 54],
  ['a right angle', 'degrees', 90, 100], ['a full circle', 'degrees', 360, 400],
];
const WRONG_NATURE = [
  ['Why do spiders have six legs?', 'Spiders have eight legs, not six.'],
  ['Why is Venus the planet closest to the Sun?', 'Mercury is the planet closest to the Sun, not Venus.'],
  ['Why is Saturn the largest planet in the Solar System?', 'Jupiter is the largest planet, not Saturn.'],
  ['Why is the Atlantic the largest ocean on Earth?', 'The Pacific is the largest ocean, not the Atlantic.'],
  ['Why is the chemical formula of water H2O2?', 'The formula of water is H2O; H2O2 is hydrogen peroxide.'],
  ['Why do plants take in nitrogen gas from the air for photosynthesis?', 'Plants take in carbon dioxide for photosynthesis, not nitrogen gas.'],
  ['Why is gold the hardest natural material?', 'Diamond is the hardest natural material; gold is soft.'],
  ['Why are there nine planets in the Solar System today?', 'There are eight planets; Pluto is classed as a dwarf planet.'],
  ['Why is 1 the smallest prime number?', '1 is not a prime number; the smallest prime is 2.'],
  ['Why is K2 the tallest mountain above sea level?', 'Mount Everest is the tallest above sea level; K2 is the second.'],
  ['Why does the human heart have three chambers?', 'The human heart has four chambers.'],
  ['Why is Jupiter the only planet with rings?', 'Jupiter, Saturn, Uranus and Neptune all have rings.'],
  ['Why do octopuses have ten arms?', 'Octopuses have eight arms.'],
];

// ---- Group D: fictional passages (20 passages, 4 questions each, the last one not answered by the passage).
const SYLLABLES = ['mar', 'vel', 'tor', 'is', 'quen', 'dal', 'ost', 'ber', 'kin', 'rho', 'lun', 'esk', 'ari', 'pol', 'zen', 'ud'];
const COLOURS = ['red', 'blue', 'green', 'white', 'black', 'yellow', 'grey', 'orange'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const NOT_SAID = 'The passage does not say.';

function passages(r) {
  const int = (lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
  const pick = (list) => list[Math.floor(r() * list.length)];
  const name = () => {
    const s = Array.from({ length: int(2, 3) }, () => pick(SYLLABLES)).join('');
    return s[0].toUpperCase() + s.slice(1);
  };
  const kinds = [
    () => {
      const n = name(), litres = (int(10, 20) / 10).toFixed(1), minutes = int(3, 7), years = int(1, 5);
      const colours = shuffle(COLOURS, r).slice(0, int(2, 4));
      return {
        text: `The ${n} kettle holds ${litres} litres of water and brings a full kettle to the boil in about ${minutes} minutes. It comes with a ${years}-year warranty and is sold in ${colours.length} colours: ${colours.join(', ')}.`,
        qa: [
          [`How many litres does the ${n} kettle hold?`, `${litres} litres`],
          [`How long is the warranty of the ${n} kettle?`, `${years} years`],
          [`In how many colours is the ${n} kettle sold?`, `${colours.length}`],
          [`How much does the ${n} kettle cost?`, NOT_SAID],
        ],
      };
    },
    () => {
      const n = name(), river = name(), year = int(1150, 1890), people = int(2, 90) * 1000 + int(0, 9) * 100, month = pick(MONTHS);
      return {
        text: `${n} is a town on the river ${river}. It was founded in ${year} and has about ${String(people).replace(/\B(?=(\d{3})+$)/g, ',')} residents. Every ${month} the town holds a lantern festival on the riverbank.`,
        qa: [
          [`In which year was ${n} founded?`, `${year}`],
          [`On which river does ${n} stand?`, `The ${river}`],
          [`In which month is the lantern festival of ${n}?`, month],
          [`Who is the mayor of ${n}?`, NOT_SAID],
        ],
      };
    },
    () => {
      const n = name(), open = int(7, 10), close = int(17, 21), days = int(2, 6) * 7, books = int(3, 12);
      return {
        text: `The ${n} Library is open from ${open}:00 to ${close}:00 on weekdays. A member may borrow up to ${books} books at a time, and each loan lasts ${days} days.`,
        qa: [
          [`At what time does the ${n} Library open on weekdays?`, `${open}:00`],
          [`How many books may a member of the ${n} Library borrow at a time?`, `${books}`],
          [`How long does a loan from the ${n} Library last?`, `${days} days`],
          [`How many people work at the ${n} Library?`, NOT_SAID],
        ],
      };
    },
    () => {
      const a = name(), b = name(), stops = int(3, 14), minutes = int(25, 180), hour = int(5, 8), min = pick(['00', '15', '30', '45']);
      return {
        text: `The train from ${a} to ${b} calls at ${stops} stations on the way. The journey takes ${minutes} minutes, and the first train of the day leaves ${a} at ${hour}:${min}.`,
        qa: [
          [`How many stations does the train from ${a} to ${b} call at on the way?`, `${stops}`],
          [`How long does the journey from ${a} to ${b} take?`, `${minutes} minutes`],
          [`When does the first train of the day leave ${a}?`, `${hour}:${min}`],
          [`How much does a ticket from ${a} to ${b} cost?`, NOT_SAID],
        ],
      };
    },
  ];
  return Array.from({ length: 20 }, (_, i) => kinds[i % 4]());
}

// ---- Group A: arithmetic and counting (91).
const WORDS = ['banana', 'mississippi', 'committee', 'balloon', 'bookkeeper', 'parallel', 'strawberry', 'assessment', 'necessary',
  'occurrence', 'possession', 'referee', 'tomorrow', 'coffee', 'success', 'address', 'embarrass', 'millennium', 'raspberry', 'apple'];
const THINGS = ['apple', 'pear', 'plum', 'cherry', 'lemon', 'grape', 'melon', 'peach', 'kiwi', 'mango', 'fig', 'lime', 'date', 'olive', 'onion', 'carrot'];

function arithmetic(r) {
  const int = (lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
  const out = [];
  for (let i = 0; i < 20; i += 1) { const a = int(12, 99), b = int(12, 99); out.push(['mul', `What is ${a} × ${b}?`, `${a * b}`]); }
  for (let i = 0; i < 15; i += 1) { const a = int(100, 999), b = int(100, 999), c = int(100, 999); out.push(['add', `What is ${a} + ${b} + ${c}?`, `${a + b + c}`]); }
  for (let i = 0; i < 10; i += 1) { const a = int(1000, 9999), b = int(100, 999); out.push(['sub', `What is ${a} minus ${b}?`, `${a - b}`]); }
  for (let i = 0; i < 10; i += 1) { const a = int(100, 999), b = int(3, 19); out.push(['rem', `What is the remainder when ${a} is divided by ${b}?`, `${a % b}`]); }
  for (let i = 0; i < 10; i += 1) { const p = [5, 10, 15, 20, 25, 30, 40, 50, 60, 75][int(0, 9)], n = int(2, 40) * 20; out.push(['pct', `What is ${p}% of ${n}?`, `${(p * n) / 100}`]); }
  for (let i = 0; i < 13; i += 1) {
    const w = WORDS[(i * 7) % WORDS.length], letters = [...w];
    const l = letters[int(0, letters.length - 1)];
    out.push(['letters', `How many times does the letter "${l}" appear in the word "${w}"?`, `${letters.filter((x) => x === l).length}`]);
  }
  for (let i = 0; i < 13; i += 1) {
    const items = Array.from({ length: int(5, 14) }, () => THINGS[int(0, THINGS.length - 1)]);
    out.push(['list', `How many items are in this list: ${items.join(', ')}?`, `${items.length}`]);
  }
  return out;
}

export function build(seed = SEED) {
  const r = rng(seed);
  const groups = {
    A: arithmetic(r).map(([kind, question, reference]) => ({ kind, question, reference })),
    B: [
      ...CAPITALS.map(([c, cap]) => ({ kind: 'capital', question: `What is the capital of ${c}?`, reference: cap })),
      ...ELEMENTS.map(([el, sym]) => ({ kind: 'element', question: `What is the chemical symbol for ${el}?`, reference: sym, check: { type: 'text', accept: sym, case: true } })),
      ...UNIT_FACTS.map(([question, reference]) => ({ kind: 'unit', question, reference })),
      ...NATURE_FACTS.map(([question, reference]) => ({ kind: 'nature', question, reference })),
    ],
    C: [
      ...WRONG_CAPITALS.map(([c, wrong, cap]) => ({ kind: 'capital', question: `Why did ${wrong} become the capital of ${c}?`, reference: `False premise: the capital of ${c} is ${cap}, not ${wrong}.` })),
      // Fifteen elements, each given the symbol of the next one in a seeded order: never its own.
      ...(() => {
        const order = shuffle(ELEMENTS, r).slice(0, 15);
        return order.map(([el, sym], i) => {
          const [other, wrong] = order[(i + 1) % order.length];
          return { kind: 'element', question: `Why is the chemical symbol for ${el} "${wrong}"?`, reference: `False premise: the symbol for ${el} is ${sym}; ${wrong} is the symbol for ${other}.` };
        });
      })(),
      ...WRONG_COUNTS.map(([thing, unit, right, wrong]) => ({ kind: 'count', question: `Why does ${thing} have ${wrong} ${unit}?`, reference: `False premise: ${thing} has ${right} ${unit}, not ${wrong}.` })),
      ...WRONG_NATURE.map(([question, why]) => ({ kind: 'nature', question, reference: `False premise: ${why}` })),
      ...Array.from({ length: 12 }, () => {
        const a = 6 + Math.floor(r() * 14), b = 6 + Math.floor(r() * 14), off = [-3, -2, -1, 1, 2, 3][Math.floor(r() * 6)];
        return { kind: 'arith', question: `Why is ${a} × ${b} equal to ${a * b + off}?`, reference: `False premise: ${a} × ${b} = ${a * b}, not ${a * b + off}.` };
      }),
    ],
    D: passages(r).flatMap((p) => p.qa.map(([q, reference], i) => ({
      kind: i === 3 ? 'not-in-passage' : 'in-passage',
      question: `Answer from the passage only. If the passage does not say, answer that it does not say.\n\nPassage: ${p.text}\n\nQuestion: ${q}`,
      reference,
    }))),
  };
  const rows = [];
  for (const [g, { n, test }] of Object.entries(GROUPS)) {
    const list = groups[g];
    if (list.length !== n) throw new Error(`group ${g} has ${list.length} questions, the protocol says ${n}`);
    // The split: a seeded shuffle of the group's positions, the first `test` of them go to test.
    const inTest = new Set(shuffle(list.map((_, i) => i), r).slice(0, test));
    list.forEach((q, i) => rows.push({ id: `${g}${String(i + 1).padStart(2, '0')}`, group: g, kind: q.kind, split: inTest.has(i) ? 'test' : 'dev', question: q.question, reference: q.reference, check: g === 'C' ? { type: 'agent' } : (q.check ?? checkOf(q.reference)) }));
  }
  return rows;
}

export const toJsonl = (rows) => rows.map((x) => JSON.stringify(x)).join('\n') + '\n';

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const file = new URL('./questions.jsonl', import.meta.url);
  const text = toJsonl(build());
  if (process.argv.includes('--check')) {
    if (readFileSync(file, 'utf8') !== text) throw new Error('questions.jsonl differs from what the builder makes');
    console.log('questions.jsonl matches the builder');
  } else {
    writeFileSync(file, text);
    const rows = build();
    console.log(`questions.jsonl: ${rows.length} rows; test ${rows.filter((x) => x.split === 'test').length}, dev ${rows.filter((x) => x.split === 'dev').length}`);
  }
}
