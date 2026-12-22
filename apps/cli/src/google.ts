declare const __NOCTURNE_GOOGLE__: { clientId: string; clientSecret: string } | undefined;
export const google = typeof __NOCTURNE_GOOGLE__ === "undefined" ? undefined : __NOCTURNE_GOOGLE__;
