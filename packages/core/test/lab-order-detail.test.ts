import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { parseLabOrderDetailHtml } from "../src/lab-orders/detail.js";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const ref = { ord: "opaqueOrdToken1" };

describe("parseLabOrderDetailHtml", () => {
  test("extracts items grid and header chrome", () => {
    const html = readFileSync(join(fixtures, "lab-order-detail.html"), "utf8");
    const detail = parseLabOrderDetailHtml(html, ref);
    expect(detail.ref).toEqual(ref);
    expect(detail.labOrderId).toBe("opaqueLabOrderId1");
    expect(detail.validFrom).toBe("10/03/2025");
    expect(detail.validTo).toBe("10/06/2025");
    expect(detail.items).toHaveLength(2);
    expect(detail.items[0]).toMatchObject({
      section: "דם",
      testName: "ספירת דם כללית",
    });
    expect(detail.items[1]!.testName).toContain("כימיה");
  });

  const grid = (rows: string) => `<form><table id="x_gvLabOrdersItem">${rows}</table></form>`;
  const headings = "<tr><th>MARK</th><th>MARK</th></tr>";

  test.each([
    ["a sign-in page", `<form action="InfoOtpLogin.aspx">MARK</form>`, "REAUTHENTICATION_REQUIRED"],
    ["a fault", `<div><span>תקלה זמנית. נסה שוב מאוחר יותר</span></div>`, "PORTAL_TEMPORARY_FAULT"],
    ["an unrelated page", "<h1>MARK</h1><table><tr><td>MARK</td></tr></table>", "LIST_PART_MISSING"],
    ["an empty body", "", "LIST_PART_MISSING"],
    ["a grid with headings only", grid(headings), "LIST_PART_MISSING"],
    ["a heading row of td cells", grid("<tr><td>MARK</td><td>MARK</td></tr><tr><td>MARK</td><td>MARK</td></tr>"), "LIST_HEADINGS_MISSING"],
  ])("%s is an error", (_, html, code) => {
    expect(() => parseLabOrderDetailHtml(html, ref)).toThrow(expect.objectContaining({ code }));
    expect(() => parseLabOrderDetailHtml(html, ref)).toThrow(expect.objectContaining({ message: expect.not.stringContaining("MARK") }));
  });
});
