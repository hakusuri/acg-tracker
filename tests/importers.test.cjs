const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
const modules = new Map();
function load(file) {
  if (modules.has(file)) return modules.get(file);
  const exports = {};
  modules.set(file, exports);
  const compiled = ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  vm.runInThisContext(`(function(exports,require){${compiled}\n})`, { filename: file })(exports, (specifier) => {
    if (specifier === './importers') return load('src/lib/importers.ts');
    throw Error(`Unexpected runtime dependency: ${specifier}`);
  });
  return exports;
}
const importers = load('src/lib/importers.ts');
const prefills = load('src/lib/prefills.ts');
const anilist = (entry, scale = 10) => importers.parseAniListJson(JSON.stringify({ data: { MediaListCollection: { lists: [{ entries: [entry] }] } } }), scale)[0];

test('AniList FALL maps to the existing autumn enum', () => {
  const work = anilist({ media: { type: 'ANIME', season: 'FALL', title: { romaji: 'A' } } });
  assert.equal(work.season, 'autumn');
});
test('AniList volume progress is not confused with chapter progress', () => {
  const work = anilist({ progress: 20, progressVolumes: 2, media: { type: 'MANGA', title: { romaji: 'A' }, volumes: 10, chapters: 100 } });
  assert.equal(work.current_count, 2); assert.equal(work.total_count, 10); assert.equal(work.count_unit, 'volume');
});
test('Chapter-only imports retain chapter quantities and their unit', () => {
  const work = anilist({ progress: 20, media: { type: 'MANGA', title: { romaji: 'A' }, chapters: 100 } });
  assert.equal(work.current_count, 20); assert.equal(work.total_count, 100); assert.equal(work.count_unit, 'chapter');
});
test('Missing volume progress stays unknown instead of using chapters', () => {
  const work = anilist({ progress: 20, media: { type: 'MANGA', title: { romaji: 'A' }, volumes: 10 } });
  assert.equal(work.current_count, null);
});
test('Explicit score scales handle low values without guessing', () => {
  const media = { type: 'ANIME', title: { romaji: 'A' } };
  assert.equal(anilist({ score: 20, media }, 100).my_rating, 2);
  assert.equal(anilist({ score: 8, media }, 10).my_rating, 8);
  assert.equal(anilist({ score: 4, media }, 5).my_rating, 8);
  assert.equal(anilist({ scoreRaw: 8, score: 9, media }, 10).my_rating, 0.8);
});
test('Bangumi personal ratings and reading states retain their meaning', () => {
  const [work] = importers.parseBangumiCsv('名称,我的评分,状态\nTitle,8,在读');
  assert.equal(work.my_rating, 8); assert.equal(work.rating, null); assert.equal(work.status, 'watching');
});
test('CSV preserves quoted commas, quotes, CRLF and multiline notes', () => {
  assert.deepEqual(importers.parseCsv('name,notes\r\n"A,B","line 1\nline ""2"""\r\n'), [['name', 'notes'], ['A,B', 'line 1\nline "2"']]);
});
test('API release date is not written as the user start date', () => {
  const work = prefills.mapBangumiPrefill({ id: 1, name: 'A', nameCn: '', btype: 2, date: '2010-01-01', summary: '', score: 8, image: null, eps: 12, totalEpisodes: 12, volumes: null, tags: [] });
  assert.equal(work.year, 2010); assert.equal(work.start_date, null);
});
