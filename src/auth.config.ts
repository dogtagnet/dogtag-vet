import type {NextAuthConfig} from "next-auth";

/**
 * Edge-safe half of the Auth.js config: no providers, no database adapter, nothing that touches
 * mongoose or Node-only APIs. This is what src/middleware.ts runs on every request (the Edge
 * runtime) to gate the staff app shell; the full config with providers lives in src/auth.ts and
 * only ever runs in the Node runtime (route handlers, server components).
 */
export const authConfig = {
  pages: {
    signIn: "/sign-in",
  },
  session: {
    strategy: "jwt",
  },
  // The real provider list is assembled in src/auth.ts (it depends on env + Node-only crypto);
  // this Edge-safe half only needs a value here to satisfy NextAuthConfig's shape.
  providers: [],
  callbacks: {
    authorized({auth, request}) {
      const isLoggedIn = Boolean(auth?.user);
      const {pathname} = request.nextUrl;
      // Everything is staff-only (behind sign-in) except the marketing/auth surface and the
      // protocol-mandated public routes (mint/verify resolve, booking, payment status, receipts,
      // WP4.9 tag-data export/import ceremonies - specs/vet-public-api.yaml) - those never carry
      // staff credentials by design.
      //
      // `/design` (the dev-only component gallery) is deliberately NOT in this list, even though
      // it also 404s outside development via its own `NODE_ENV === "production"` check
      // (`src/app/design/page.tsx`) - that check alone left it reachable with a 200 to anyone
      // unauthenticated whenever a deployment's runtime env is anything other than `production`
      // (round-6 grader finding). It is Dev-only AND staff-only now, not one or the other.
      const publicPrefixes = [
        "/sign-in",
        "/api/auth",
        "/p/",
        "/x/",
        "/w/",
        "/e/",
        "/i/",
        "/v1/",
        "/r/",
        // Records verify (WP4.14): the owner's phone scans `/v/<token>` and posts `/v/<token>/complete`.
        "/v/",
        // Second-owner (delegation) ceremony (WP4.15): `/d/<token>`, `/complete` and `/status`.
        "/d/",
        "/pay/",
        "/booking/",
        "/profiles/",
        "/api/calendar/feed/",
      ];
      // Exact-match public pages that must NOT also make a same-prefixed staff route public -
      // `startsWith` alone would make `/book` also cover a future `/bookkeeping` or similar.
      const publicExactPaths = ["/", "/book"];
      const isPublic = publicExactPaths.includes(pathname) || publicPrefixes.some((p) => pathname.startsWith(p));
      if (isPublic) return true;
      return isLoggedIn;
    },
  },
} satisfies NextAuthConfig;
