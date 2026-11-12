import { describe, expect, it } from "vitest";
import { DICTIONARIES, t, type Key } from "./i18n";

const keys = Object.keys(DICTIONARIES.en) as Key[];
const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort();

describe("portal dictionary", () => {
  it("has every English key in Swahili and nothing extra", () => {
    expect(Object.keys(DICTIONARIES.sw).sort()).toEqual([...keys].sort());
  });
  it("has no empty text", () => {
    for (const lang of ["en", "sw"] as const) for (const key of keys) expect(DICTIONARIES[lang][key].trim(), `${lang}:${key}`).not.toBe("");
  });
  it("uses the same placeholders in both languages", () => {
    for (const key of keys) expect(placeholders(DICTIONARIES.sw[key]), key).toEqual(placeholders(DICTIONARIES.en[key]));
  });
  it("fills placeholders and leaves unknown ones", () => {
    expect(t("en", "home.account", { number: "A-1" })).toBe("Account A-1");
    expect(t("sw", "home.account")).toBe("Akaunti {number}");
  });
});
