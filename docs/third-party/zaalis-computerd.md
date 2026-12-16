# zaalis-computerd — dépendances tierces

Moteur natif Windows de l'outil `computer` (lot 3 du plan live-agent).
Toutes les dépendances sont des bibliothèques Rust open source compilées dans
le binaire. Aucune ne contacte un service externe. Les licences ont été
relevées le 2026-12-16 dans les `Cargo.toml` des crates verrouillées par
`rust/Cargo.lock`.

| Crate | Version | Licence retenue | Rôle |
|---|---|---|---|
| windows, windows-core, windows-future, windows-collections, windows-implement, windows-interface, windows-link, windows-numerics, windows-result, windows-strings, windows-threading | 0.62.2 / 0.3.x / 0.2.x | MIT OR Apache-2.0 | Appels aux API de Windows (Win32, UI Automation, Windows.Media.Ocr) |
| regex, regex-automata, regex-syntax | 1.13.1 / 0.4.18 / 0.8.11 | MIT OR Apache-2.0 | Motif des cibles sensibles (`guard`) |
| aho-corasick, memchr | 1.1.5 / 2.8.3 | Unlicense OR MIT | Dépendances de regex |
| flate2 | 1.1.9 | MIT OR Apache-2.0 | Compression zlib du PNG |
| miniz_oxide | 0.8.9 | MIT OR Zlib OR Apache-2.0 | Moteur deflate de flate2 |
| adler2 | 2.0.1 | 0BSD OR MIT OR Apache-2.0 | Somme Adler-32 |
| simd-adler32 | 0.3.10 | MIT | Somme Adler-32 |
| crc32fast | 1.5.0 | MIT OR Apache-2.0 | CRC des blocs PNG |
| base64 | 0.22.1 | MIT OR Apache-2.0 | Image en base64 |
| serde_json, serde_core, itoa, zmij | 1.0.151 / 1.0.229 / 1.0.18 / 1.0.23 | MIT OR Apache-2.0 (zmij : MIT) | JSON par lignes |
| cfg-if | 1.0.4 | MIT OR Apache-2.0 | Dépendance de crc32fast |
| proc-macro2, quote, syn, unicode-ident | 2.x | MIT OR Apache-2.0 (unicode-ident : + Unicode-3.0) | Compilation uniquement (macros de `windows`) |

Pour les crates à double licence, le produit applique MIT. Aucune n'est sous
GPL, AGPL ou FSL.

Le moteur utilise aussi des composants livrés avec Windows : UI Automation,
l'OCR `Windows.Media.Ocr`, GDI et `SendInput`. Ils ne sont pas redistribués.
