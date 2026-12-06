// What the judge sends to a classifier carries no contact detail that has a shape. The row side
// is already bounded by the operator's `row_fields` allowlist; this covers free text: the ask,
// and any string inside an allowed field.

import { describe, expect, test } from "bun:test";
import { scrubIdentifiers, scrubPhones } from "../src/judge";

describe("contact details are removed from what the judge sends", () => {
  test("emails and links, wherever they sit in a string", () => {
    expect(
      scrubIdentifiers(
        "Like jane.doe+work@acme-corp.co.uk, see https://www.linkedin.com/in/jane-doe-123/ or linkedin.com/in/jdoe and http://x.io/a?b=1.",
      ),
    ).toBe("Like [email], see [link] or [link] and [link]");
  });

  test("what only looks like a link reaches the classifier as written", () => {
    for (const s of ["Node.js/React, CI/CD", "B2B SaaS, 50-200 people", "acme.com", "v1.2/v1.3"])
      expect(scrubIdentifiers(s)).toBe(s);
  });

  test("phone numbers in an ask; a date range in a row is not a phone", () => {
    expect(scrubPhones("call +33 6 12 34 56 78 or (415) 555-0199 x")).toBe(
      "call [phone] or [phone] x",
    );
    // Never run on row fields, and this is why:
    expect(scrubPhones("2019 - 2024")).toBe("2019 - 2024");
    expect(scrubPhones("16 months, 3 roles, 2 companies")).toBe("16 months, 3 roles, 2 companies");
  });
});
