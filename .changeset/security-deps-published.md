---
"@zazuko/yasgui-utils": minor
"@zazuko/yasqe": minor
"@zazuko/yasr": minor
"@zazuko/yasgui": minor
---

Update runtime dependencies to resolve security advisories in the published bundles.

The published bundles vendor their runtime dependencies, so a dependency fix only
reaches consumers once the bundles are rebuilt and released.

- `dompurify` 3.4.13 -> 3.5.1, and the declared range raised to `^3.5.1` so the
  advisory range (`<=3.4.18`) can no longer be resolved. Fixes seven advisories
  covering DOM XSS via `IN_PLACE` and `SAFE_FOR_TEMPLATES` bypasses.
- `query-string` `^6.10.1` -> `^10.0.1` in `@zazuko/yasqe`, dropping the
  vulnerable `decode-uri-component` transitive dependency (denial of service via
  quadratic decoding of malformed percent-encoded input). This was the only
  advisory visible to consumers of `@zazuko/yasqe`, `@zazuko/yasr` and
  `@zazuko/yasgui`.
- `jquery` 3.7.1 -> 3.8.0 and `papaparse` 5.6.0 -> 5.7.2.

`query-string` v8 removed its namespace exports, so the imports in `@zazuko/yasqe`
now use the default export. The public API is unchanged: `getUrlParams`,
`configToQueryParams` and `queryParamsToConfig` keep the same signatures, and
`ParsedQuery` is still the parameter and return type.
