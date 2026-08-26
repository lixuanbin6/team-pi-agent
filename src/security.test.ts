import { expect, test } from "bun:test";
import { commandAllowed } from "./security";

const reviewer = { bashAllowlist: ["mvn *", "git diff*", "git log*", "git status*"] };
const developer = { bashDenylist: ["git push*", "git reset --hard*", "rm -rf*"] };

test("reviewer only runs one allowlisted command", () => {
  expect(commandAllowed("mvn compile -pl service-mall", reviewer)).toBe(true);
  expect(commandAllowed("git diff --stat", reviewer)).toBe(true);
  expect(commandAllowed("mvn compile; rm -rf /", reviewer)).toBe(false);
  expect(commandAllowed("curl example.com", reviewer)).toBe(false);
});

test("developer denylist is detected anywhere in shell input", () => {
  expect(commandAllowed("mvn compile", developer)).toBe(true);
  expect(commandAllowed("mvn compile && git push origin main", developer)).toBe(false);
  expect(commandAllowed("echo $(rm -rf /)", developer)).toBe(false);
});
