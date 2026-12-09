import {readdirSync, statSync} from "node:fs";
import {join, relative, sep} from "node:path";
import {describe, expect, it} from "vitest";
import {authConfig} from "@/auth.config";

/**
 * Holds the middleware gate (`authConfig.callbacks.authorized`) against the real route tree under
 * `src/app/`, so a ceremony route that the phone calls (no staff session, by design) cannot ship
 * behind the sign-in redirect unseen. The route-handler tests call handlers directly and never pass
 * the gate; this is the test that does. (`/v/` and `/d/` shipped gated in WP4.14/WP4.15 for exactly
 * that reason.)
 *
 * How the test knows which top-level folders are public: it holds two lists, and EVERY top-level
 * folder of `src/app/` must be in one of them (or be a `(group)` folder, whose children are staff
 * pages and are each checked as staff-only). A new top-level folder in neither list fails with a
 * message that says which list to add it to. The route addresses themselves are read from the tree.
 */

/** Top-level folders whose every route is public (the phone's ceremonies and the public wire). */
const PUBLIC_FOLDERS = ["p", "x", "w", "e", "i", "v", "d", "r", "v1", "pay", "booking", "profiles"];
/** Top-level folders that are public pages by exact address only (anything under them is staff). */
const PUBLIC_EXACT_FOLDERS: Record<string, string> = {book: "/book", "sign-in": "/sign-in"};
/** Top-level folders that are staff-only (`/api` has its own public exceptions below). */
const STAFF_FOLDERS = ["api", "design"];
/** Public sub-trees of `/api` (Auth.js itself and the ICS feed, which carries its own token). */
const PUBLIC_API_PREFIXES = ["/api/auth", "/api/calendar/feed/"];

const APP_DIR = join(__dirname, "..", "..", "src", "app");
const SAMPLE_TOKEN = "0123456789abcdef0123456789abcdef";

function isAuthorized(pathname: string, signedIn: boolean): boolean {
  type Args = Parameters<NonNullable<typeof authConfig.callbacks.authorized>>[0];
  const request = {nextUrl: new URL(`https://vet.example.com${pathname}`)} as Args["request"];
  const auth = (signedIn ? {user: {id: "staff-1"}, expires: "2999-01-01T00:00:00.000Z"} : null) as Args["auth"];
  const result = authConfig.callbacks.authorized!({auth, request});
  if (typeof result !== "boolean") throw new Error("expected a synchronous boolean from authorized()");
  return result;
}

/** Every address of a `route.ts` or `page.tsx` under `dir` (route groups dropped, `[x]` filled in). */
function routeAddresses(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (name === "route.ts" || name === "page.tsx") {
        const segments = relative(APP_DIR, d)
          .split(sep)
          .filter((s) => s && !/^\(.*\)$/.test(s))
          .map((s) => (/^\[.*\]$/.test(s) ? SAMPLE_TOKEN : s));
        out.push("/" + segments.join("/"));
      }
    }
  };
  walk(dir);
  return out.sort();
}

const topLevel = readdirSync(APP_DIR).filter((n) => statSync(join(APP_DIR, n)).isDirectory());
const groups = topLevel.filter((n) => /^\(.*\)$/.test(n));
const named = topLevel.filter((n) => !groups.includes(n));
const known = new Set([...PUBLIC_FOLDERS, ...Object.keys(PUBLIC_EXACT_FOLDERS), ...STAFF_FOLDERS]);

describe("the gate against the route tree of src/app", () => {
  it("knows every top-level folder (a new one must be listed as public or staff here)", () => {
    const unknown = named.filter((n) => !known.has(n));
    expect(
      unknown,
      `New top-level folder(s) in src/app: ${unknown.join(", ")}. Decide: if the phone or a public caller reaches it ` +
        `with no staff session, add it to PUBLIC_FOLDERS here AND to publicPrefixes in src/auth.config.ts; ` +
        `if it is staff-only, add it to STAFF_FOLDERS.`,
    ).toEqual([]);
  });

  it("every listed public folder exists (a rename must not silently drop a check)", () => {
    for (const f of PUBLIC_FOLDERS) expect(named, `${f} is listed public but is not in src/app`).toContain(f);
  });

  for (const folder of PUBLIC_FOLDERS) {
    const addresses = routeAddresses(join(APP_DIR, folder));
    it(`lets an anonymous request through to every route of /${folder} (${addresses.length} routes)`, () => {
      expect(addresses.length).toBeGreaterThan(0);
      for (const a of addresses) expect(isAuthorized(a, false), `anonymous ${a} must be public`).toBe(true);
    });
  }

  it("lets the exact public pages through, and nothing under them", () => {
    for (const [folder, path] of Object.entries(PUBLIC_EXACT_FOLDERS)) {
      expect(named).toContain(folder);
      expect(isAuthorized(path, false), path).toBe(true);
    }
    expect(isAuthorized("/", false)).toBe(true);
    expect(isAuthorized("/book", false)).toBe(true);
    expect(isAuthorized("/bookkeeping", false)).toBe(false);
    expect(isAuthorized("/book/anything", false)).toBe(false);
  });

  const staffAddresses = [
    ...groups.flatMap((g) => routeAddresses(join(APP_DIR, g))),
    ...routeAddresses(join(APP_DIR, "design")),
    ...routeAddresses(join(APP_DIR, "api")).filter((a) => !PUBLIC_API_PREFIXES.some((p) => a.startsWith(p))),
  ];

  it("holds the staff pages and API behind sign-in, and lets a signed-in user through", () => {
    expect(staffAddresses.length).toBeGreaterThan(20);
    for (const a of staffAddresses) {
      expect(isAuthorized(a, false), `anonymous ${a} must NOT be let through`).toBe(false);
      expect(isAuthorized(a, true), `signed-in ${a} must be let through`).toBe(true);
    }
  });

  it("holds the named staff examples", () => {
    for (const a of [
      "/dashboard",
      "/api/pets",
      "/api/verify/records/start",
      "/design",
      "/clients",
      "/api/tags/import-sessions",
      "/settings",
    ]) {
      expect(isAuthorized(a, false), `anonymous ${a}`).toBe(false);
      expect(isAuthorized(a, true), `signed-in ${a}`).toBe(true);
    }
    expect(staffAddresses).toContain("/api/pets");
    expect(staffAddresses).toContain("/api/verify/records/start");
  });
});
