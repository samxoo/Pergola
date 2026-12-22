import assert from "node:assert/strict";
import { test } from "node:test";
import { searchTerms, toLatin, whereFound } from "./search.js";

test("a query is its words, whatever the spacing and case", () => {
  assert.deepEqual(searchTerms("  CRM   თიქეთი "), ["crm", "თიქეთი"]);
  assert.deepEqual(searchTerms("   "), []);
});

test("a title that shows the word needs no explaining", () => {
  assert.equal(whereFound("მესიჯის შაბლონები", ["შაბლონი აქაც წერია"], ["შაბლონ"]), null);
});

test("a card called image comes with the line that matched", () => {
  const texts = ["სხვა რამე", "ამ ფანჯარაში\nფილტრი არ მუშაობს"];
  assert.equal(whereFound("image", texts, ["ფილტრი"]), "ამ ფანჯარაში ფილტრი არ მუშაობს");
});

test("the line explains the word the title is missing, not the one it has", () => {
  assert.equal(whereFound("Fix login", ["login page", "breaks on Safari"], ["login", "safari"]), "breaks on Safari");
});

test("a long comment is cut around the word, at spaces", () => {
  const long = `${"before ".repeat(20)}needle ${"after ".repeat(40)}`;
  const line = whereFound("image", [long], ["needle"])!;
  assert.match(line, /^…before .*needle after .*after…$/);
  assert.ok(line.length < 150);
});

test("a name typed in Georgian meets the same name spelled in Latin", () => {
  assert.equal(toLatin("გვანცა"), "gvantsa");
  assert.ok(toLatin("Gvantsa Kuchuashvili").includes(toLatin("გვანცა")));
  assert.equal(toLatin("ცისკარიშვილი"), "tsiskarishvili");
  assert.equal(toLatin("სამხარაძე"), "samkharadze");
  assert.equal(toLatin("Eka"), toLatin("ეკა"));
});

test("found by number alone, there is no line to show", () => {
  assert.equal(whereFound("image", ["a comment"], ["prg-12"]), null);
});
