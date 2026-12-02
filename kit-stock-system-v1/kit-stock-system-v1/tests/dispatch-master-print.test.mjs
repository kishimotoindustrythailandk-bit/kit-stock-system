import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as qrcode from "qrcode";

function loadModule(path, dependencies) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } });
  const exports = {};
  new Function("exports", "require", outputText)(exports, (id) => dependencies[id]);
  return exports;
}

const qr = loadModule("../app/dispatch-master-qr.ts", {});
const { masterPrintLabels, renderMasterPrint } = loadModule("../app/dispatch-master-print.ts", {
  "./dispatch-master-qr": qr, qrcode,
});

test("batch labels retain each Master Sample's scannable payload, without duplicates", () => {
  const labels = masterPrintLabels([
    { materialCode: "PART-A", partName: "A" },
    { materialCode: "PART-B", partName: "B" },
    { materialCode: " part-a ", partName: "Duplicate" },
  ]);
  assert.deepEqual(labels.map((label) => qr.parseDispatchMasterQr(label.payload)), ["PART-A", "PART-B"]);
  assert.throws(() => masterPrintLabels([{ materialCode: "PART|A", partName: "Invalid" }]), /PART\|A/);
});

test("one print action includes all decoded labels in a single document", async () => {
  const decoded = [];
  const printed = [];
  const labels = masterPrintLabels(Array.from({ length: 7 }, (_, index) => ({
    materialCode: `PART-${index + 1}`, partName: `Name ${index + 1}`,
  })));
  function element(name) {
    return {
      name, children: [],
      append(...children) { this.children.push(...children); },
      appendChild(child) { this.append(child); },
      replaceChildren(...children) {
        assert.equal(decoded.length, labels.length);
        this.children = children;
      },
      async decode() {
        assert.match(this.src, /^data:image\/png;base64,/);
        decoded.push(this.src);
      },
    };
  }
  const doc = { documentElement: {}, head: element("head"), body: element("body"), createElement: element };
  await renderMasterPrint({ document: doc, print: () => printed.push(doc) }, labels);
  const [button, sheet] = doc.body.children;
  assert.deepEqual(sheet.children.map((row) => row.children.length), [2, 2, 2, 1]);
  assert.equal(new Set(decoded).size, 7);
  const sections = sheet.children.flatMap((row) => row.children);
  assert.deepEqual(sections.map((section) => section.children[1].textContent), labels.map((label) => label.materialCode));
  assert.deepEqual(printed, []);
  button.onclick();
  assert.deepEqual(printed, [doc]);
});
