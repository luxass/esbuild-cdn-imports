const SEED = 0x6d2b79f5;
const VERSIONS = ["1.2.3", "2.0.0-beta.3", "3.4.5+build.2", "next", "latest", "2.7.0"] as const;

/** Covers every declared version shape twice, with fixed seeded names and branch markers. */
export function npmPackageCases() {
  let state = SEED;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
  return VERSIONS.flatMap((version, index) =>
    [false, true].map((scoped) => {
      const marker = next().toString(36);
      const kind = index % 2 === 0 ? "import" : "require";
      const subpath = index % 3 === 0 ? "" : `/features/${marker}`;
      const name = `${scoped ? "@fixture/" : ""}pkg-${marker}`;
      const specifier = `${name}${version === "latest" ? "" : `@${version}`}${subpath}`;
      return { kind, name, version, subpath, specifier, marker } as const;
    }),
  );
}
