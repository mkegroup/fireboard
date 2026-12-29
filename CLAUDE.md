# Notes for anyone (person or AI) changing Fire Ground Board

- **web/facts.txt is the product fact sheet.** Sydän, the agent that writes FGB's social posts, chief texts and outreach emails,
  reads it from https://fire.mkegroup.ca/facts.txt every few hours. When you add or change a feature, a price, the trial or the
  founding offer, update web/facts.txt in the same commit. Plain sentences, no marketing fluff, nothing that isn't live yet.
- Public copy never mentions who builds it or where. It's an MKE Group Inc. product, signed "The Fire Ground Board team".
- Bump the cache name in web/sw.js on every web change, and MARKETING_VERSION in ios/App/App.xcodeproj when the iPhone app needs a release.
- Tests: `bash supabase/tests/run.sh`, `cd supabase/functions && deno check */index.ts`, `python3 tools/translations.py`.
