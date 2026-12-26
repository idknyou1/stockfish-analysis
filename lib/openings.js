// Small offline opening table (ECO-style). Longest matching move prefix wins.
// Format: 'ECO|Name|space separated SAN moves'
const RAW = [
  'B00|King\'s Pawn Game|e4', 'C20|King\'s Pawn Game|e4 e5', 'C40|King\'s Knight Opening|e4 e5 Nf3',
  'C60|Ruy Lopez|e4 e5 Nf3 Nc6 Bb5', 'C65|Ruy Lopez: Berlin Defense|e4 e5 Nf3 Nc6 Bb5 Nf6',
  'C68|Ruy Lopez: Exchange Variation|e4 e5 Nf3 Nc6 Bb5 a6 Bxc6', 'C78|Ruy Lopez: Morphy Defense|e4 e5 Nf3 Nc6 Bb5 a6',
  'C50|Italian Game|e4 e5 Nf3 Nc6 Bc4', 'C53|Italian Game: Giuoco Piano|e4 e5 Nf3 Nc6 Bc4 Bc5',
  'C51|Evans Gambit|e4 e5 Nf3 Nc6 Bc4 Bc5 b4', 'C55|Two Knights Defense|e4 e5 Nf3 Nc6 Bc4 Nf6',
  'C44|Scotch Game|e4 e5 Nf3 Nc6 d4', 'C46|Three Knights Game|e4 e5 Nf3 Nc6 Nc3',
  'C47|Four Knights Game|e4 e5 Nf3 Nc6 Nc3 Nf6', 'C42|Petrov\'s Defense|e4 e5 Nf3 Nf6',
  'C41|Philidor Defense|e4 e5 Nf3 d6', 'C30|King\'s Gambit|e4 e5 f4', 'C25|Vienna Game|e4 e5 Nc3',
  'C23|Bishop\'s Opening|e4 e5 Bc4', 'C21|Center Game|e4 e5 d4 exd4', 'C21|Danish Gambit|e4 e5 d4 exd4 c3',
  'B20|Sicilian Defense|e4 c5', 'B23|Sicilian Defense: Closed|e4 c5 Nc3', 'B22|Sicilian Defense: Alapin Variation|e4 c5 c3',
  'B21|Sicilian Defense: Smith-Morra Gambit|e4 c5 d4 cxd4 c3', 'B30|Sicilian Defense: Old Sicilian|e4 c5 Nf3 Nc6',
  'B40|Sicilian Defense: French Variation|e4 c5 Nf3 e6', 'B50|Sicilian Defense|e4 c5 Nf3 d6',
  'B33|Sicilian Defense: Sveshnikov Variation|e4 c5 Nf3 Nc6 d4 cxd4 Nxd4 Nf6 Nc3 e5',
  'B70|Sicilian Defense: Dragon Variation|e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 g6',
  'B90|Sicilian Defense: Najdorf Variation|e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6',
  'C00|French Defense|e4 e6', 'C01|French Defense: Exchange Variation|e4 e6 d4 d5 exd5',
  'C02|French Defense: Advance Variation|e4 e6 d4 d5 e5', 'C03|French Defense: Tarrasch Variation|e4 e6 d4 d5 Nd2',
  'C11|French Defense: Classical Variation|e4 e6 d4 d5 Nc3 Nf6', 'C15|French Defense: Winawer Variation|e4 e6 d4 d5 Nc3 Bb4',
  'B10|Caro-Kann Defense|e4 c6', 'B12|Caro-Kann Defense: Advance Variation|e4 c6 d4 d5 e5',
  'B13|Caro-Kann Defense: Exchange Variation|e4 c6 d4 d5 exd5', 'B18|Caro-Kann Defense: Classical Variation|e4 c6 d4 d5 Nc3 dxe4 Nxe4 Bf5',
  'B01|Scandinavian Defense|e4 d5', 'B07|Pirc Defense|e4 d6 d4 Nf6 Nc3', 'B06|Modern Defense|e4 g6',
  'B02|Alekhine\'s Defense|e4 Nf6', 'B00|Nimzowitsch Defense|e4 Nc6',
  'A40|Queen\'s Pawn Game|d4', 'D00|Queen\'s Pawn Game|d4 d5', 'D02|London System|d4 d5 Bf4', 'D02|London System|d4 d5 Nf3 Nf6 Bf4',
  'A46|London System|d4 Nf6 Bf4', 'D01|Veresov Attack|d4 d5 Nc3', 'A45|Trompowsky Attack|d4 Nf6 Bg5',
  'A46|Torre Attack|d4 Nf6 Nf3 e6 Bg5', 'A45|Indian Game|d4 Nf6', 'A46|Indian Game|d4 Nf6 Nf3',
  'D06|Queen\'s Gambit|d4 d5 c4', 'D20|Queen\'s Gambit Accepted|d4 d5 c4 dxc4', 'D30|Queen\'s Gambit Declined|d4 d5 c4 e6',
  'D35|Queen\'s Gambit Declined: Exchange Variation|d4 d5 c4 e6 Nc3 Nf6 cxd5', 'D10|Slav Defense|d4 d5 c4 c6',
  'D43|Semi-Slav Defense|d4 d5 c4 c6 Nf3 Nf6 Nc3 e6', 'D80|Grünfeld Defense|d4 Nf6 c4 g6 Nc3 d5',
  'E60|King\'s Indian Defense|d4 Nf6 c4 g6', 'E90|King\'s Indian Defense: Normal Variation|d4 Nf6 c4 g6 Nc3 Bg7 e4 d6 Nf3',
  'E20|Nimzo-Indian Defense|d4 Nf6 c4 e6 Nc3 Bb4', 'E12|Queen\'s Indian Defense|d4 Nf6 c4 e6 Nf3 b6',
  'E00|Catalan Opening|d4 Nf6 c4 e6 g3', 'A60|Benoni Defense|d4 Nf6 c4 c5 d5 e6', 'A57|Benko Gambit|d4 Nf6 c4 c5 d5 b5',
  'A43|Old Benoni Defense|d4 c5', 'A80|Dutch Defense|d4 f5',
  'A10|English Opening|c4', 'A20|English Opening: Reversed Sicilian|c4 e5', 'A30|English Opening: Symmetrical Variation|c4 c5',
  'A04|Réti Opening|Nf3', 'A09|Réti Opening|Nf3 d5 c4', 'A07|King\'s Indian Attack|Nf3 d5 g3',
  'A02|Bird\'s Opening|f4', 'A01|Nimzowitsch-Larsen Attack|b3', 'A00|Polish Opening|b4', 'A00|Grob Opening|g4',
];

const TABLE = RAW.map((r) => {
  const [eco, name, moves] = r.split('|');
  return { eco, name, moves: moves.split(' ') };
}).sort((a, b) => b.moves.length - a.moves.length);

const clean = (s) => s.replace(/[+#!?]/g, '');

/** Returns { eco, name, plies } for the longest matching opening, or null. */
export function identifyOpening(sans) {
  const list = sans.map(clean);
  for (const o of TABLE) {
    if (o.moves.length > list.length) continue;
    if (o.moves.every((m, i) => m === list[i])) return { eco: o.eco, name: o.name, plies: o.moves.length };
  }
  return null;
}
