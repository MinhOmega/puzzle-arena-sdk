<!-- SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Word list sources and licenses

The files in `data/` are **generated**, not hand-curated. Regenerate them with:

```sh
node --max-old-space-size=8192 scripts/build-wordlists.ts
```

The script downloads the sources below into `node_modules/.cache/wordlists/` (about 320 MB, cached), filters
and ranks the words, and writes `data/en.ts`, `data/vi.ts` and `data/blocklist.ts`. The only hand-written data
are the short policy lists at the bottom of the script: grammatical stop words and extra sensitive words.

Attribution and the verbatim license/copyright notices that must ship with the data (CC BY, MIT, SCOWL/WordNet):
`THIRD-PARTY-NOTICES.txt` (shown on /terms → "Nguồn dữ liệu & giấy phép"). The blocklists ship in the word-search
client chunk and the worker, not just in tests.

## English — `data/en.ts`

| Source | What we use | License |
|---|---|---|
| [SCOWL 2020.12.07](http://wordlist.aspell.net/) (Kevin Atkinson) | `english-words` + `american-words`, levels 10/20/35/40. Lowercase a–z only, so proper names, abbreviations, contractions, digits and hyphens are excluded. | SCOWL permissive license (use, copy, modify, distribute and sell, keeping the copyright notice). Levels ≤ 40 come from public-domain lists (Moby Words II, Brian Kelk's UK English Wordlist, 12Dicts, Alan Beale's 3esl) plus WordNet-derived inflections (WordNet license, permissive). |
| [Leipzig Corpora Collection](https://wortschatz.uni-leipzig.de/en/download/English) `eng_news_2024_300K` | Word frequencies only, used to rank the SCOWL words. Words that are mostly capitalized even mid-sentence (proper nouns) are dropped. | CC BY 4.0 ("The text corpora offered for download are made available under the Creative Commons licence CC BY"). Attribution: D. Goldhahn, T. Eckart, U. Quasthoff, *Building Large Monolingual Dictionaries at the Leipzig Corpora Collection*, LREC 2012. |

The top 16 000 words by frequency are kept (length 3–14, stop words removed) and split into tiers:
1 = rank 1–2 500, 2 = –6 000, 3 = –10 500, 4 = –16 000.

## Vietnamese — `data/vi.ts`

Every Vietnamese word list with a clear license that we found is GPL. That includes Hồ Ngọc Đức's Viet74K /
Viet39K / Viet22K / Viet11K, which `duyet/vietnamese-wordlist` and the hunspell/aspell `vi` dictionaries
redistribute, and which `@vntk/dictionary` relabels as MIT. Wiktionary-derived lists are CC BY-SA. To avoid
both, the Vietnamese list is **mined from a CC BY corpus**:

| Source | What we use | License |
|---|---|---|
| [Leipzig Corpora Collection](https://wortschatz.uni-leipzig.de/en/download/Vietnamese) `vie_news_2022_1M` | Sentences, used to count syllable unigrams, bigrams and trigrams. | CC BY 4.0 (same attribution as above). |

Mining rules (see `buildVietnamese` in the script):

- Candidates are adjacent **lowercase** syllables. Capitalized proper nouns are excluded, and pairs never cross punctuation.
- Every syllable must have a Vietnamese shape (onset + vowel + coda, no f/j/w/z). This rejects loanwords like "video" or "filler".
- Neither syllable may be a grammatical function word (của, các, đã, được, …).
- Frequency ≥ 15 and pointwise mutual information ≥ 5.5.
- A pair that is mostly a fragment of a longer word is dropped. For example "mạng xã" comes from "mạng xã hội". The 3-syllable word is kept instead when it is itself cohesive.
- At least one syllable must carry a Vietnamese mark. This rejects unaccented text and English.

The result is about 8 000 words of 2–3 syllables, ranked by frequency into 4 tiers of roughly 18 / 25 / 29 / 29 %.
Single syllables are not used, because the corpus cannot tell free words from bound Sino-Vietnamese morphemes.

## Blocklists — `data/blocklist.ts`

| Source | License |
|---|---|
| [LDNOOBW](https://github.com/LDNOOBW/List-of-Dirty-Naughty-Obscene-and-Otherwise-Bad-Words) `en` | CC BY 4.0 |
| [dsojevic/profanity-list](https://github.com/dsojevic/profanity-list) `en.txt` | MIT |
| [blue-eyes-vn/vietnamese-offensive-words](https://github.com/blue-eyes-vn/vietnamese-offensive-words) | MIT. Only entries spelled with Vietnamese diacritics are used: teencode/no-diacritic variants such as "cac" collide with innocent words like "các". |
| Extra policy lists in `scripts/build-wordlists.ts` | ours: sexual terms, drugs, killing/suicide, slurs |

How the blocklists are applied:

- **English:** a word is dropped when it is a blocked word, or when it contains a blocked root (`fuck`, `nigg`, …) that never occurs inside an innocent word.
- **Vietnamese:** a word is dropped when any of its syllables is blocked (lồn, đĩ, dâm, …) or when it contains a blocked phrase (tình dục, …).
- **Tests:** `words.test.ts` re-checks the generated lists and many generated puzzles against these lists.
- **Word search:** the random filler letters are also scanned so that they never spell a blocked English word.
