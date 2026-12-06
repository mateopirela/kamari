import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatTechnicianReply,
  identity,
  mapSourcesToDocs,
  resolveEquipment,
  shouldUseTechnician,
  type CatalogEntry,
  type TechnicianResponse,
} from "../src/lib/technician-agent.ts";

const CATALOG: CatalogEntry[] = [
  {
    filename: "MCHF-EC402s_spm.pdf",
    manual_key: "MCHF-EC402s",
    brand: "Merrychef",
    models: ["EC402s"],
    title: "EC402s US Service & Parts Manual Issue 5",
    doc_kind: "service_parts",
  },
  {
    filename: "TBC-G5_spm.pdf",
    manual_key: "TBC-G5",
    brand: "TurboChef",
    models: ["G5"],
    title: "G5 Rapid Cook Oven Service Manual",
    doc_kind: "service_parts",
  },
  {
    filename: "ICE-ICE0250-ICE2100_sm.pdf",
    manual_key: "ICE-ICE0250-ICE2100",
    brand: "Ice-O-Matic",
    models: ["ICE0500HA5"],
    title: "11-1000 ICE Series Service and Installation Manual",
    doc_kind: "service",
  },
];

describe("identity", () => {
  it("strips non-alphanumerics and uppercases", () => {
    assert.equal(identity("EC-402s"), "EC402S");
    assert.equal(identity("ice 0500 ha5"), "ICE0500HA5");
  });
});

describe("resolveEquipment", () => {
  it("matches a catalog model inside a freeform device string", () => {
    const hit = resolveEquipment("Merrychef EC402s rapid cook", CATALOG);
    assert.ok(hit);
    assert.equal(hit.modelNumber, "EC402s");
    assert.equal(hit.brand, "Merrychef");
  });

  it("prefers the longer model token", () => {
    const hit = resolveEquipment("Ice-O-Matic ICE0500HA5 half cube", CATALOG);
    assert.ok(hit);
    assert.equal(hit.modelNumber, "ICE0500HA5");
  });

  it("returns null when nothing matches", () => {
    assert.equal(resolveEquipment("Rational iCombi Pro 10-1/1", CATALOG), null);
  });
  it("does not guess a shorter model or an unverified suffix variant", () => {
    assert.equal(resolveEquipment("TurboChef G500", CATALOG), null);
    assert.equal(resolveEquipment("TurboChef G5-X", CATALOG), null);
    assert.equal(resolveEquipment("Merrychef EC-402s", CATALOG)?.modelNumber, "EC402s");
  });
  it("requires a brand when the same model belongs to multiple manufacturers", () => {
    const shared = [...CATALOG, { ...CATALOG[1], brand: "Other" }];
    assert.equal(resolveEquipment("G5 oven", shared), null);
    assert.equal(resolveEquipment("Other G5 oven", shared)?.brand, "Other");
  });
});

describe("shouldUseTechnician", () => {
  const equipment = {
    modelNumber: "G5",
    brand: "TurboChef",
    manualKey: "TBC-G5",
    title: "G5 Rapid Cook Oven Service Manual",
  };

  it("requires equipment and a text question", () => {
    assert.equal(shouldUseTechnician({ equipment, question: "F2 error", imageCount: 0 }), true);
    assert.equal(shouldUseTechnician({ equipment: null, question: "F2 error", imageCount: 0 }), false);
    assert.equal(shouldUseTechnician({ equipment, question: "", imageCount: 1 }), false);
  });
});

describe("formatTechnicianReply", () => {
  it("renders summary, steps with page cites, and clarification questions", () => {
    const response: TechnicianResponse = {
      request_id: "r1",
      trace_id: "t1",
      status: "needs_clarification",
      summary: "I need the control variant before going further.",
      steps: [],
      warnings: ["Isolate power first."],
      sources: [],
      questions: ["Is this a CF1B-FS or CF1B-HS?"],
      error_code: null,
    };
    const text = formatTechnicianReply(response);
    assert.match(text, /I need the control variant/);
    assert.match(text, /Warning: Isolate power first/);
    assert.match(text, /I need to know: Is this a CF1B-FS/);
  });

  it("numbers steps and cites printed page labels", () => {
    const response: TechnicianResponse = {
      request_id: "r1",
      trace_id: "t1",
      status: "answered",
      summary: "Check the high-limit first.",
      steps: [
        {
          id: "s1",
          order: 1,
          instruction: "Reset the high-limit switch.",
          when: "After a trip",
          expected_observations: ["Clicks when pressed"],
          stop_conditions: ["No continuity"],
          evidence_ids: ["abc:p12"],
        },
      ],
      warnings: [],
      sources: [
        {
          evidence_id: "abc:p12",
          manual_key: "FM-2424E",
          title: "Flatbottom Series Electric Fryers Service & Parts Manual",
          brand: "Frymaster",
          pdf_page: 12,
          page_label: "1-8",
        },
      ],
      questions: [],
      error_code: null,
    };
    const text = formatTechnicianReply(response);
    assert.match(text, /1\. Reset the high-limit switch/);
    assert.match(text, /When: After a trip/);
    assert.match(text, /page 1-8/);
  });
});

describe("mapSourcesToDocs", () => {
  it("matches app docs by title overlap", () => {
    const ids = mapSourcesToDocs(
      [
        {
          evidence_id: "x",
          manual_key: "MCHF-EC402s",
          title: "EC402s US Service & Parts Manual Issue 5",
          brand: "Merrychef",
          pdf_page: 10,
          page_label: null,
        },
      ],
      [
        {
          id: "d-merry",
          title: "Merrychef EC402s service manual",
          kind: "manual",
          category: "Oven",
          source: "Parts Town",
          addedAt: "2026-01-01",
        },
      ],
    );
    assert.deepEqual(ids, ["d-merry"]);
  });
});
