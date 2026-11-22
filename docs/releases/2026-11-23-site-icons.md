# Hamhang Production site icons

User authorized the supplied artwork as the favicon for both UAT and Prod on 2026-11-23 (Asia/Bangkok).

The whole supplied image is retained without cropping. Assets: ICO with 16/32/48 px frames, PNG at 48/192 px and Apple touch icon at 180 px. Page links use version query `20261123` to distinguish the new icons from browser cache entries.

| Environment | Previous version | Icon release |
| --- | --- | --- |
| UAT | 6d1ed0b6-b98f-468f-a7fd-ce3a3ed8558e | 16c13d7f-d2dd-454f-81b0-82d83d05aeef |
| Prod | b3815405-2c28-4727-9cd8-93ec54d59c75 | 9ac4665d-0e77-4ff3-996d-3657af119248 |

Each release was patched from that environment's downloaded deployed modules with tools/patch-bundled-site-icons.mjs. Prod retains its existing four-module application; the UAT homepage redesign was not promoted. Only icon assets, icon links on index/planner/admin HTML and binary asset decoding changed. Application handlers, other modules, configuration and binding names/types remain unchanged.

Verification passed:

- Deployment bundle test serves exact binary image bytes and empty HEAD responses in both environments.
- Before/after runtime comparison preserves HTML apart from icon links, all existing static assets and private-route behavior.
- Live UAT and Prod: login succeeds, browser decodes the 48 px icon, all four files return exact expected bytes, and all three HTML pages remain byte-identical after removing the injected icon links.
- All 15 UAT and 11 Prod pre-existing non-HTML assets retain their SHA-256 hashes. No browser JavaScript errors. Health responses and all binding names/types match the pre-release state.

Application source branch: codex/site-icons-uat-prod; application commit dd35ca0cb9de18a291d1a6105ea3fa36e1df445e. Browser bookmark caches may require revisiting the site to refresh an existing stored icon.
