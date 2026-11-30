import { describe, expect, it } from "vitest";
import { closeHidesWindow } from "./window";

describe("closeHidesWindow", () => {
  it("is_true_on_macos_where_closing_hides_the_window", () => {
    expect(closeHidesWindow("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15")).toBe(true);
  });

  it("is_false_on_windows_and_linux", () => {
    expect(closeHidesWindow("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36")).toBe(false);
    expect(closeHidesWindow("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15")).toBe(false);
  });
});
