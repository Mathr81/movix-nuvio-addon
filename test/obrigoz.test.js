const test = require('node:test');
const assert = require('node:assert');
const { cleanTitle } = require('../src/addons/obrigoz');

test('cleanTitle coupe sur tout tiret separateur, court ou long', () => {
  assert.strictEqual(cleanTitle('Drive – The Pretenders'), 'Drive');
  assert.strictEqual(cleanTitle('Drive — The Pretenders'), 'Drive');
  assert.strictEqual(cleanTitle('Drive - The Pretenders'), 'Drive');
  assert.strictEqual(cleanTitle('Spider-Man: No Way Home'), 'Spider-Man');
  assert.strictEqual(cleanTitle('Drive-Away Dolls'), 'Drive-Away Dolls');
});

test("pickResult refuse un autre film plutot que de prendre le premier resultat", () => {
  const { pickResult } = require('../src/addons/obrigoz');
  const found = [
    { title: 'Cocorico 2', year: '2026' },
    { title: 'Drive - The Pretenders', year: '2026' },
    { title: 'Drive Angry', year: '2011' },
    { title: 'Drive', year: '2011' },
    { title: 'Dune : Deuxième Partie', year: '2024' },
  ];
  assert.strictEqual(pickResult(found, ['Coco', 'Coco'], '2017'), null);
  assert.strictEqual(pickResult(found, ['Drive – The Pretenders', 'Drive - The Pretenders'], '2026').title, 'Drive - The Pretenders');
  assert.strictEqual(pickResult(found, ['Drive', 'Drive'], '2011').title, 'Drive');
  assert.strictEqual(pickResult(found, ['Dune : Troisième partie', 'Dune: Part Three'], '2026'), null);
  assert.strictEqual(pickResult(found, ['Dune : Deuxième partie', 'Dune: Part Two'], '2025').title, 'Dune : Deuxième Partie');
});

test('cleanTitle retire les caracteres invisibles de TMDB', () => {
  assert.strictEqual(cleanTitle("‎Avatar Aang, le dernier maître de l'air"), "Avatar Aang, le dernier maître de l'air");
});

test('demenagement: nouveau domaine et prefixe d\'accueil lus sur les pages du site', () => {
  const { movedTo, homePrefix } = require('../src/addons/obrigoz');
  assert.strictEqual(movedTo('<h1>yadlov devient purdav.com</h1>'), 'purdav.com');
  assert.strictEqual(movedTo('yadlov a changé d’adresse : le site est maintenant sur purdav.com https://purdav.com/'), 'purdav.com');
  assert.strictEqual(movedTo('<html>Page introuvable</html>'), null);
  assert.strictEqual(homePrefix('<a class="btn" href="1ac2060">Entrer</a>'), '1ac2060');
  assert.strictEqual(homePrefix('<a href="#top">'), null);
});

test('parseSearchResults lit la grille refaite en 12/2026 (zagziv)', () => {
  const { parseSearchResults } = require('../src/addons/obrigoz');
  const html = '<div class="gr gr--2"><div class="c c1"><div class="c__cadre"><a class="aff" href="/65b2ee4/b/zagziv/64771192"><img src="x.jpg"></a></div><a class="c__titre" href="/65b2ee4/b/zagziv/64771192">Superman</a><span class="note"><span>2025</span><span>À l&#039;affiche</span></span></div>'
    + '<div class="c c1"><div class="c__cadre"><span class="vo">VOSTFR</span></div><a class="c__titre" href="/65b2ee4/b/zagziv/64782916">Batman v Superman : L&#039;Aube de la Justice</a><span class="note"><span>2016</span></span></div></div>';
  assert.deepStrictEqual(parseSearchResults(html), [
    { id: '64771192', title: 'Superman', year: '2025', vostfr: false },
    { id: '64782916', title: "Batman v Superman : L'Aube de la Justice", year: '2016', vostfr: true },
  ]);
});
