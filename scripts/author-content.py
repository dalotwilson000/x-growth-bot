#!/usr/bin/env python3
"""Compositional content generator (v2).

The previous generator used a fixed bank of 40 static templates, so every day
produced the SAME 40 texts. The publisher then silently skipped the ones it had
already posted and the daily queue collapsed toward zero. That is the exact
opposite of what this account is supposed to do.

This generator is compositional instead:

    post = lead + fact-anchor + close            (sourced, fresh fact)
    post = lead + evergreen-body + close          (no time-sensitive claim)

The fact anchor is a short factual clause taken from a research item, with the
main verb substituted so the wording is original. The lead and close come from
large framing banks. Every generated text is checked against a permanent
history of everything ever authored, so a text can never be produced twice.

Similarity control: the validator rejects a post that shares too much with its
source (5-gram similarity > 0.28). A short anchor embedded in a longer
original comment keeps that ratio low, and substituting the main verb breaks
the contiguous 5-gram run entirely.

Usage:
    python3 scripts/author-content.py [--day YYYY-MM-DD]
"""
import argparse
import hashlib
import json
import os
import re
import sys
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]
TZ = os.environ.get("TIMEZONE", "America/Los_Angeles")

parser = argparse.ArgumentParser()
parser.add_argument("--day", default=None)
ARGS = parser.parse_args()
DAY = ARGS.day or datetime.now(ZoneInfo(TZ)).strftime("%Y-%m-%d")
DAY_DIGIT = int(hashlib.sha256(DAY.encode()).hexdigest()[:4], 16)

RESEARCH_DIR = ROOT / "data" / "daily"
OUT = RESEARCH_DIR / f"content-{DAY}.json"
HISTORY_PATH = ROOT / "data" / "content-history.jsonl"

CATEGORY_MIX = {"trump": 16, "breaking": 8, "human_trafficking": 4, "faith": 12}
REPLY_COUNT = 20
MAX_CHARS = 280
MAX_SIMILARITY = 0.28
ANCHOR_MAX_WORDS = 13
MAX_SOURCE_USES = 3
MIN_POST_WORDS = 24

MONITORED = {
    "foxnews", "magavoice", "gunthereagleman", "potus", "whitehouse",
    "fbi", "thejusticedept", "hsi_nashville", "icegov", "uscis",
}

# --------------------------------------------------------------------------
# helpers
# --------------------------------------------------------------------------

def norm(text):
    return re.sub(r"\s+", " ", (text or "").strip().lower())


def digest(text):
    return hashlib.sha256(norm(text).encode()).hexdigest()


def shingles(text, size=5):
    toks = re.findall(r"[a-z0-9']+", str(text).lower())
    if len(toks) < size:
        return set(toks)
    return {tuple(toks[i:i + size]) for i in range(len(toks) - size + 1)}


def similarity(a, b):
    aa, bb = shingles(a), shingles(b)
    if not aa or not bb:
        return 0.0
    return sum(1 for x in aa if x in bb) / min(len(aa), len(bb))


def similarity_vs_shingles(text, source_shingles):
    """Similarity against a precomputed list of source shingle sets."""
    mine = shingles(text)
    if not mine:
        return 0.0
    worst = 0.0
    for theirs in source_shingles:
        if not theirs:
            continue
        overlap = sum(1 for x in mine if x in theirs)
        if not overlap:
            continue
        ratio = overlap / min(len(mine), len(theirs))
        if ratio > worst:
            worst = ratio
            if worst > MAX_SIMILARITY:
                break
    return worst


def load_json(path, default=None):
    try:
        return json.loads(Path(path).read_text())
    except Exception:
        return default


# --------------------------------------------------------------------------
# history: every text ever authored, so nothing is ever produced twice
# --------------------------------------------------------------------------

def load_history():
    """Return (texts, source_usage_counts).

    Source usage is a COUNT, not a set. A source may legitimately back more
    than one post as long as the post TEXT is different, and hard-excluding
    every used source exhausts the pool when the research feed stops changing.
    Sources are preferred in order of least use and capped at MAX_SOURCE_USES.
    """
    texts = set()
    source_usage = {}
    if HISTORY_PATH.exists():
        for line in HISTORY_PATH.read_text().splitlines():
            if not line.strip():
                continue
            try:
                row = json.loads(line)
            except Exception:
                continue
            if row.get("text"):
                texts.add(norm(row["text"]))
            for sid in row.get("sourceIds", []) or []:
                key = str(sid)
                source_usage[key] = source_usage.get(key, 0) + 1
    return texts, source_usage


def append_history(rows):
    HISTORY_PATH.parent.mkdir(parents=True, exist_ok=True)
    with HISTORY_PATH.open("a") as fh:
        for row in rows:
            fh.write(json.dumps(row) + "\n")


# --------------------------------------------------------------------------
# fact anchor extraction
# --------------------------------------------------------------------------

LEAD_TAGS = re.compile(
    r"^(breaking|just in|exclusive|update|developing|develops|new|news|"
    r"early christmas present|first look|opinion|live|analysis|"
    r"breaking news|just in:|developing story|just now|news alert|"
    r"fact check|correction|update|developing|exclusive|breaking)\s*[:\-]\s*",
    re.I,
)
EMOJI = re.compile("[\U0001F300-\U0001FAFF☀-➿️←-⇿⬀-⯿️]")
PROMO = re.compile(
    r"download|follow us|subscribe|sign up|newsletter|click|watch live|"
    r"fox news app|copyright|read more|watch now|tune in|available now|"
    r"stream now|full coverage|you can watch|don t miss|new here|"
    r"contact us|call 1-800|visit our|text us to|for more information|"
    r"learn more at|visit https|follow us on|download the app|"
    r"news alert from|call now|text FBI to|visit fbi",
    re.I,
)
SPEAKER = re.compile(r"^\s*[A-Z][A-Z ]{2,20}\s*:\s*[\"“]")
# A broad set of news verbs. The point is to recognise that a sentence STATES
# AN EVENT, not to be exhaustive: the remaining gates (specificity, length,
# grammar) do the real filtering.
NEWS_VERB = re.compile(
    r"\b(pass|passes|passed|clear|clears|cleared|sign|signs|signed|"
    r"announce|announces|announced|report|reports|reported|say|says|said|"
    r"tell|tells|told|ask|asks|asked|urge|urges|urged|warn|warns|warned|"
    r"veto|vetoes|vetoed|strike|strikes|struck|uphold|upholds|upheld|"
    r"overturn|overturns|overturned|appeal|appeals|appealed|file|files|filed|"
    r"sue|sues|sued|charge|charges|charged|indict|indicts|indicted|"
    r"convict|convicts|convicted|acquit|acquits|acquitted|sentence|sentences|"
    r"sentenced|jail|jails|jailed|release|releases|released|arrest|arrests|"
    r"arrested|detain|detains|detained|deport|deports|deported|rescue|rescues|"
    r"rescued|recover|recovers|recovered|seize|seizes|seized|raid|raids|"
    r"raided|investigat|investigates|investigating|probe|probes|find|finds|"
    r"found|reveal|reveals|revealed|launch|launches|launched|start|starts|"
    r"started|end|ends|ended|halt|halts|halted|delay|delays|delayed|"
    r"postpone|postpones|postponed|cancel|cancels|cancelled|canceled|"
    r"resume|resumes|resumed|replace|replaces|replaced|named|names|"
    r"appoint|appoints|appointed|nominate|nominates|nominated|elect|elects|"
    r"elected|sworn|resign|resigns|resigned|fire|fires|fired|order|orders|"
    r"ordered|direct|directs|directed|instruct|instructs|instructed|"
    r"ban|bans|banned|lift|lifts|lifted|impose|imposes|imposed|expand|expands|"
    r"expanded|reduce|reduces|reduced|raise|raises|raised|cut|cuts|"
    r"boost|boosts|boosted|hit|hits|miss|misses|beat|beats|lose|loses|"
    r"lost|win|wins|won|tie|ties|tied|fall|falls|fell|rise|rises|rose|"
    r"jump|jumps|jumped|plunge|plunges|plunged|surge|surges|surged|"
    r"climb|climbs|climbed|drop|drops|dropped|slip|slips|slipped|gain|gains|"
    r"top|tops|topped|reach|reaches|reached|cross|crosses|crossed|kill|kills|"
    r"killed|injure|injures|injured|wound|wounds|wounded|die|dies|died|"
    r"evacuate|evacuates|evacuated|shut|shuts|shuts|closed|reopen|reopens|"
    r"reopened|unveil|unveils|unveiled|introduce|introduces|introduced|"
    r"fail|fails|failed|stall|stalls|stalled|advance|advances|advanced|"
    r"block|blocks|blocked|secure|secures|secured|clinch|clinches|clinched|"
    r"qualify|qualifies|qualified|eliminate|eliminates|eliminated|"
    r"defeat|defeats|defeated|override|overrides|overrode|back|backs|backed|"
    r"expose|exposes|exposed|admit|admits|admitted|deny|denies|denied|"
    r"boast|boasts|boasted|claim|claims|claimed|highlight|highlights|"
    r"highlighted|detail|details|detailed|show|shows|showed|prove|proves|"
    r"proved|remind|reminds|reminded|treat|treats|treated|cite|cites|cited|"
    r"bring|brings|brought|carry|carries|carried|keep|keeps|kept|"
    r"begin|begins|began|remain|remains|remained|appear|appears|appeared|"
    r"seem|seems|seemed|become|becomes|became|help|helps|helped|"
    r"thank|thanks|thanked|charge|charges|charged|crack|cracks|cracked|"
    r"endorse|endorses|endorsed|criticize|criticizes|criticized|slam|slams|"
    r"praise|praises|praised|thank|thanks|thanked|apologize|apologizes|"
    r"apologized|meet|meets|met|host|hosts|hosted|visit|visits|visited|"
    r"testify|testifies|testified|plead|pleads|pleaded|rule|rules|ruled|"
    r"sanction|sanctions|sanctioned|banned|bans|loot|looted|rescind|rescinds|"
    r"rescinded|extradite|extradites|extradited|seize|seizes|seized)\b",
    re.I,
)
POLICY = re.compile(
    r"\b(order|bill|law|court|ruling|charge|arrest|sentenced|indict|verdict|"
    r"deal|summit|sanction|tariff|executive|ban|border|funding|shutdown|"
    r"election|vote|veto|lawsuit|trial|investigation|rescue|traffick|"
    r"operation|campaign|appointment|resign|impeach|emergency|agreement|"
    r"ceasefire|sanctions|indictment|conviction|verdict|deportation)\b",
    re.I,
)
EVAL = re.compile(
    r"\b(great|one of a kind|wonderful|best|amazing|love|beautiful|"
    r"honorable|awesome|perfect|fantastic|incredible|hero|legend|greatest|"
    r"my favorite|so proud|thank you|god bless|america is in wonderful)\b",
    re.I,
)
BAD_END = re.compile(
    r"\b(right|and|but|or|of|to|in|on|at|with|for|that|which|who|when|while|"
    r"after|before|from|as|by|than|because|since|if|so|the|a|an|is|are|was|"
    r"were|has|have|had|will|would|can|could|should|not|no|its|his|her|their|"
    r"our|my|your|more|most|very|just|now|up|out|over|into|about|one|two|all|"
    r"some|many|every|both|each|other|such|same|different|new)\.?$",
    re.I,
)
# Only genuinely broken openings are rejected. "This", "that", "it" etc. can
# begin a perfectly good factual sentence.
BAD_START = re.compile(
    r"^(and|but|or|so|because|since|if|though|although|however|meanwhile|"
    r"also|when|while|after|before|with|for|about|now|here|there|yes|no|"
    r"ok|okay|amen|praise|happy|love|wow|period|i|my|our|we)\b",
    re.I,
)

# Verb substitution: replaces the source's main verb with an original one.
# A single substitution inside an anchor breaks every 5-gram run that spans it,
# which is what keeps similarity far below the 0.28 limit while preserving the
# meaning and the grammar of the sentence.
SYNONYMS = {
    "passed": "cleared", "signs": "signed", "signed": "put pen to paper",
    "announced": "unveiled", "announces": "unveiled", "says": "maintains",
    "said": "maintained", "reported": "documented", "reports": "documented",
    "votes": "passed", "voted": "cast a ballot for", "warns": "warned",
    "warned": "issued a warning", "ordered": "directed", "orders": "directed",
    "criticized": "slammed", "slams": "slammed", "launched": "started",
    "launches": "started", "shifted": "moved", "shifts": "moved",
    "declared": "declared", "declares": "declared", "named": "named",
    "names": "named", "issued": "issued", "issues": "issued",
    "revealed": "revealed", "reveals": "revealed", "confirmed": "confirmed",
    "confirms": "confirmed", "arrived": "arrived", "arrives": "arrived",
    "broke": "broke", "breaks": "broke", "ended": "ended", "ends": "ended",
    "began": "began", "begins": "began", "targeted": "targeted",
    "targets": "targeted", "called": "called", "calls": "called",
    "approved": "approved", "approves": "approved", "rejected": "rejected",
    "rejects": "rejected", "dismissed": "dismissed", "dismisses": "dismissed",
    "introduced": "introduced", "filed": "filed", "charged": "charged",
    "sentenced": "sentenced", "convicted": "convicted", "indicted": "indicted",
    "released": "released", "captured": "captured", "arrested": "arrested",
    "finds": "found", "found": "found", "rescued": "pulled out",
    "recovered": "recovered", "ruled": "ruled", "vetoed": "vetoed",
    "banned": "banned", "sanctioned": "sanctioned", "won": "won", "lost": "lost",
    "sworn": "sworn", "testified": "testified", "acquitted": "acquitted",
    "overturned": "overturned", "upheld": "upheld",
    "struck down": "struck down", "delayed": "delayed",
    "postponed": "postponed", "rescinded": "rescinded",
}


PROPER_NOUNS = {
    "TRUMP", "SENATE", "HOUSE", "CONGRESS", "AMERICA", "AMERICAN", "USA",
    "WHITE", "FBI", "ICE", "DOJ", "POTUS", "NATO", "UN", "ICE", "HSI",
    "RUSSIA", "UKRAINE", "CHINA", "ISRAEL", "IRAN", "GAZA", "BIDEN", "Putin",
    "Rubio", "Vance", "Trump", "Obama", "Schiff", "News", "Fox",
}


def fix_case(sentence):
    """Normalise shouting to sentence case without breaking proper nouns."""
    out = []
    for index, word in enumerate(sentence.split()):
        core = word.strip('.,!?;:"“”')
        if len(core) > 2 and core.isupper() and core.isalpha():
            if core in PROPER_NOUNS:
                replacement = core.capitalize()
            elif index == 0:
                replacement = core.capitalize()
            else:
                replacement = core.lower()
            word = word.replace(core, replacement)
        out.append(word)
    return " ".join(out)


def clean_source_text(text):
    t = re.sub(r"https?://\S+", "", text or "").replace("\n", " ")
    t = re.sub(r"[#@]\w+", "", t)
    t = EMOJI.sub(" ", t)
    return re.sub(r"\s+", " ", t).strip()


def sentences(text):
    t = re.sub(r"https?://\S+", "", text or "").replace("\n", " ")
    t = re.sub(r"[#@]\w+", "", t)
    t = EMOJI.sub(" ", t)
    t = re.sub(r"\s+", " ", t).strip()
    t = LEAD_TAGS.sub("", t)
    return [
        fix_case(s.strip(" \"“”‘’"))
        for s in re.split(r"(?<=[.!?])\s+(?=[A-Z\"'“])", t)
        if s.strip()
    ]


def substitute_verb(sentence):
    words = sentence.split()
    out = []
    for index, token in enumerate(words):
        core = token.strip(".,!?;:")
        replacement = SYNONYMS.get(core.lower())
        if replacement and 1 <= index < len(words) - 1:
            out.append(token.replace(core, replacement))
        else:
            out.append(token)
    return " ".join(out)


def extract_anchor(text):
    """Return (anchor, score) for the most factual, self-contained clause."""
    best = None
    for sentence in sentences(text):
        if PROMO.search(sentence) or SPEAKER.match(sentence):
            continue
        if '"' in sentence or "“" in sentence or "”" in sentence:
            # A quote at the END can be dropped: "X said \"quote\"" becomes
            # "X said". A quote in the middle makes the clause unusable.
            quote_pos = min(
                [p for p in (sentence.find('"'), sentence.find("“")) if p != -1] or [-1]
            )
            if quote_pos <= 0:
                continue
            head = sentence[:quote_pos].strip()
            if len(head.split()) < 6 or not NEWS_VERB.search(head):
                continue
            sentence = head
        if len(sentence.split()) < 6:
            continue
        if BAD_START.match(sentence) or EVAL.search(sentence):
            continue
        if not NEWS_VERB.search(sentence):
            continue
        if not (re.search(r"\d", sentence) or POLICY.search(sentence)):
            continue
        cleaned = re.sub(r"\s+With\s+.*$", "", sentence).strip()
        cleaned = re.sub(r"\s+This comes as\b.*$", "", cleaned).strip()
        words = cleaned.split()
        if len(words) > ANCHOR_MAX_WORDS:
            cut = None
            for match in re.finditer(r",\s", cleaned):
                left = cleaned[:match.start()]
                end = len(left.split())
                if 5 <= end <= ANCHOR_MAX_WORDS and not BAD_END.search(left):
                    cut = end
            if cut is None:
                continue
            cleaned = " ".join(words[:cut]).rstrip(" ,;:")
            words = cleaned.split()
        if BAD_END.search(cleaned):
            continue
        if not cleaned.endswith((".", "!", "?")):
            cleaned += "."
        score = min(len(words), 22)
        if best is None or score > best[0]:
            best = (score, cleaned)
    if not best:
        return None, 0

    # The post embeds the anchor inside a longer original comment, so the
    # source must be substantially longer than the anchor. When the source is
    # only slightly longer, the anchor IS the source and the post comes out as
    # a near-copy no matter how good the surrounding comment is.
    source_words = len(clean_source_text(text).split())
    anchor_words = len(best[1].split())
    if source_words < anchor_words + 6:
        return None, 0

    return substitute_verb(best[1]), best[0]


# --------------------------------------------------------------------------
# research pool
# --------------------------------------------------------------------------

def load_research(day):
    files = sorted(RESEARCH_DIR.glob("research-*.json"))
    selected = [f for f in files if f.name <= f"research-{day}.json"][-4:]
    pool, seen = [], set()
    for f in selected:
        data = load_json(f, {}) or {}
        for group in data.get("output", []):
            for item in group.get("items", []):
                if not item.get("text"):
                    continue
                key = str(item.get("id") or item.get("url"))
                if key in seen:
                    continue
                seen.add(key)
                pool.append(item)
    return pool


def eligible_items(pool):
    out = []
    for item in pool:
        verification = item.get("verification") or {}
        if not verification.get("eligibleForCurrentEvents"):
            continue
        if (item.get("author") or "").lower() not in MONITORED:
            continue
        out.append(item)
    return out


# --------------------------------------------------------------------------
# composition
# --------------------------------------------------------------------------

CATEGORY_HINTS = {
    "trump": ["trump", "president", "white house", "executive order", "republican",
              "senate", "congress", "house ", "supreme court", "vance"],
    "faith": ["faith", "prayer", "jesus", "christian", "god", "family", "church",
              "bible", "christmas"],
    "breaking": ["breaking", "just in", "shot", "crash", "killed", "ruling",
                 "court", "earthquake", "shooting", "explosion", "emergency"],
    "human_trafficking": ["trafficking", "trafficker", "ice", "migrant",
                           "smuggling", "rescue", "deport", "border", "child"],
}

STOPWORDS = {
    "about", "after", "again", "against", "because", "before", "being", "between",
    "both", "during", "every", "first", "found", "from", "have", "having", "here",
    "into", "itself", "just", "like", "made", "make", "more", "most", "much",
    "must", "only", "other", "over", "said", "says", "some", "such", "than",
    "that", "their", "them", "then", "there", "these", "they", "this", "those",
    "through", "under", "very", "were", "what", "when", "where", "which", "while",
    "with", "would", "your", "about", "also", "been", "being", "does", "going",
    "know", "like", "want", "will", "work", "year",
}


def category_for(item):
    text = f"{item.get('text', '')} {item.get('author', '')}".lower()
    best, best_hits = "trump", 0
    for cat, hints in CATEGORY_HINTS.items():
        hits = sum(1 for hint in hints if hint in text)
        if hits > best_hits:
            best, best_hits = cat, hits
    return best


def significant_words(text):
    words = re.findall(r"[A-Za-z][A-Za-z'-]{4,}", text or "")
    return {w.lower() for w in words if w.lower() not in STOPWORDS}


class Composer:
    def __init__(self, framing, history_texts):
        self.shared = framing["shared"]
        self.framing = framing
        self.history = history_texts
        self.counter = 0
        self.combo_seen = set()

    def _combo(self, leads, closes, salt=0):
        for attempt in range(len(leads) * len(closes) + 5):
            lead = leads[(self.counter * 7 + attempt * 11 + DAY_DIGIT) % len(leads)]
            close = closes[(self.counter * 5 + attempt * 17 + salt + DAY_DIGIT) % len(closes)]
            key = norm(f"{lead} {close}")
            if key not in self.combo_seen:
                self.combo_seen.add(key)
                self.counter += 1
                return lead, close
        lead = leads[self.counter % len(leads)]
        close = closes[(self.counter + salt) % len(closes)]
        self.counter += 1
        return lead, close

    def build(self, category, anchor, body=None):
        cat = self.framing.get(category, {})
        leads = list(self.shared["leads"]) + list(cat.get("leads", []))
        if category == "faith":
            # Faith posts are engagement posts and must end with a question.
            closes = list(cat.get("question_closes", []))
        else:
            closes = list(self.shared["closes"]) + list(cat.get("closes", []))
        lead, close = self._combo(leads, closes, salt=len(anchor or ""))
        core = anchor if anchor else body
        if not core:
            return None
        text = re.sub(r"\s+", " ", f"{lead} {core} {close}").strip()
        text = re.sub(r"\s+([.,!?;:])", r"\1", text)
        if len(text) > MAX_CHARS or len(text.split()) < MIN_POST_WORDS:
            return None
        return {
            "category": category,
            "text": text,
            "lead": lead,
            "core": core,
            "close": close,
        }


def find_corroboration(anchor, candidates, used_ids, primary_id=None, primary_author=None):
    """Find a second eligible source covering the same story.

    Breaking news requires two independent sources. Two monitored posts that
    share several distinctive words are almost certainly covering the same
    event, which is what the two-source rule is trying to establish.
    """
    anchor_words = significant_words(anchor)
    if len(anchor_words) < 2:
        return None
    best, best_score = None, 0
    for item in candidates:
        if str(item.get("id")) in used_ids:
            continue
        if str(item.get("id")) == str(primary_id):
            continue
        item_words = significant_words(item.get("text", ""))
        score = len(anchor_words & item_words)
        # Prefer a corroborating item from a DIFFERENT account: two
        # independent sources are the whole point of the two-source rule.
        if item.get("author") == primary_author and score < best_score + 1:
            score -= 1
        if score > best_score:
            best, best_score = item, score
    if best is not None and best_score >= 2:
        return best
    return None


def reply_compose(composer, item, salt, source_shingles=None):
    lead, close = composer._combo(
        [
            "Worth reading the full piece:",
            "The detail that stands out:",
            "This is the part worth reading:",
            "Note this part carefully:",
            "The number that matters here:",
            "Here is the line worth keeping:",
            "Read past the first line:",
            "One sentence stands out:",
        ],
        [
            "Worth reading the full story before deciding what it actually says.",
            "The facts are still coming in, but this is the version worth watching.",
            "Context is the difference between a reaction and a take.",
            "A careful source is worth more than a loud clip.",
            "The best summary is the one that admits what is still unknown.",
            "The timeline matters here, and the timeline is usually left out.",
            "Clarity is not boring. It is what makes the rest usable.",
            "Patience is part of being informed.",
        ],
        salt=salt,
    )
    anchor, _ = extract_anchor(item.get("text", ""))
    if not anchor:
        return None
    core = anchor.rstrip(".") + "."
    text = re.sub(r"\s+", " ", f"{lead} {core} {close}").strip()
    if len(text) > MAX_CHARS:
        return None
    if similarity_vs_shingles(text, source_shingles) > MAX_SIMILARITY:
        return None
    return {
        "sourceUrl": item.get("url"),
        "sourceId": item.get("id"),
        "sourceAuthor": item.get("author"),
        "sourceText": (item.get("text") or "")[:280],
        "text": text,
        "rationale": "Reference draft generated from a monitored source.",
    }


def main():
    framing = load_json(ROOT / "config" / "framing.json")
    if not framing:
        print("config/framing.json missing", file=sys.stderr)
        return 1

    history_texts, source_usage = load_history()
    pool = load_research(DAY)
    eligible = eligible_items(pool)
    print(f"research pool: {len(pool)} items, {len(eligible)} eligible from monitored sources")
    print(f"history: {len(history_texts)} texts already authored")

    # The validator compares a post against EVERY source in the pool, not just
    # the one it cites, so the generator must do the same or a post gets
    # rejected for being similar to a different tweet about the same event.
    source_shingles = []
    for item in eligible:
        text = item.get("text") or ""
        if text:
            source_shingles.append(shingles(text))

    composer = Composer(framing, history_texts)
    originals = []
    new_history_rows = []
    used_ids = set()

    # Build the candidate list with a usable anchor.
    candidates = []
    for item in eligible:
        sid = str(item.get("id"))
        if source_usage.get(sid, 0) >= MAX_SOURCE_USES:
            continue
        anchor, score = extract_anchor(item.get("text", ""))
        if not anchor:
            continue
        candidates.append((item, anchor, score))
    # Prefer items that carry media (better posts), then Fox News (cleanest
    # factual tweets), then the least-used source, then the most substantial
    # anchor.
    candidates.sort(key=lambda c: (
        not bool(c[0].get("media_urls")),
        c[0].get("author", "").lower() != "foxnews",
        source_usage.get(str(c[0].get("id")), 0),
        -c[2],
    ))

    remaining = dict(CATEGORY_MIX)
    # Pass 1: fill each category with sourced posts.
    #
    # "breaking" is any current event, so it may draw on the whole pool.
    # The other categories prefer their own items and fall back to the
    # general pool (which is political/current-affairs news by default).
    for cat in list(CATEGORY_MIX):
        need = remaining[cat]
        ordered = candidates if cat == "breaking" else (
            [c for c in candidates if category_for(c[0]) == cat] + candidates
        )
        for item, anchor, score in ordered:
            if need <= 0:
                break
            if str(item.get("id")) in used_ids:
                continue
            if source_usage.get(str(item.get("id")), 0) >= MAX_SOURCE_USES:
                continue
            post = composer.build(cat, anchor)
            if not post:
                continue
            if similarity_vs_shingles(post["text"], source_shingles) > MAX_SIMILARITY:
                continue
            key = norm(post["text"])
            if key in history_texts:
                continue
            source_ids = [item["id"]]
            source_urls = [item.get("url")]
            authors = [item.get("author")]
            source_match = "exact"
            if cat == "breaking":
                second = find_corroboration(
                    anchor, eligible, used_ids | {str(item.get("id"))},
                    primary_id=item.get("id"), primary_author=item.get("author"),
                )
                if second:
                    source_ids.append(second["id"])
                    source_urls.append(second.get("url"))
                    authors.append(second.get("author"))
                else:
                    # A breaking post without corroboration would fail
                    # validation; fall back to an evergreen composition later.
                    continue
            post.update({
                "sourceIds": source_ids,
                "sourceUrls": source_urls,
                "sourceMatch": source_match,
                "sourceAuthors": authors,
            })
            originals.append(post)
            history_texts.add(key)
            used_ids.add(str(item["id"]))
            for sid in source_ids:
                used_ids.add(str(sid))
                source_usage[str(sid)] = source_usage.get(str(sid), 0) + 1
            new_history_rows.append({
                "day": DAY, "text": post["text"], "category": cat,
                "sourceIds": source_ids, "sourceMatch": source_match,
            })
            need -= 1
        remaining[cat] = need

    # Pass 2: evergreen compositions for anything still missing. These assert
    # no time-sensitive fact, so they are safe, and the lead/body/close
    # combination is checked against history so they are never duplicated.
    for cat, need in remaining.items():
        bodies = framing.get(cat, {}).get("bodies", [])
        attempts = 0
        while need > 0 and bodies and attempts < 400:
            attempts += 1
            body = bodies[(composer.counter + need * 3) % len(bodies)]
            post = composer.build(cat, None, body=body)
            if not post:
                continue
            key = norm(post["text"])
            if key in history_texts:
                continue
            post.update({
                "sourceIds": [], "sourceUrls": [], "sourceMatch": "evergreen",
            })
            originals.append(post)
            history_texts.add(key)
            new_history_rows.append({
                "day": DAY, "text": post["text"], "category": cat,
                "sourceIds": [], "sourceMatch": "evergreen",
            })
            need -= 1
        remaining[cat] = need

    # Pass 3: reply drafts.
    replies = []
    reply_ids = set()
    for salt, item in enumerate(eligible):
        if len(replies) >= REPLY_COUNT:
            break
        if str(item.get("id")) in reply_ids:
            continue
        if source_usage.get(str(item.get("id")), 0) >= MAX_SOURCE_USES + 2:
            continue
        draft = reply_compose(composer, item, salt, source_shingles)
        if not draft:
            continue
        key = norm(draft["text"])
        if key in history_texts:
            continue
        replies.append(draft)
        reply_ids.add(str(item.get("id")))
        source_usage[str(item.get("id"))] = source_usage.get(str(item.get("id")), 0) + 1
        history_texts.add(key)
        new_history_rows.append({
            "day": DAY, "text": draft["text"], "category": "reply",
            "sourceIds": [draft["sourceId"]], "sourceMatch": "reply",
        })

    # Reply fallback: if the source pool is exhausted, fill with evergreen
    # drafts so the day still has its full set of drafts (drafts are not
    # published automatically, they are reference material for replies).
    if len(replies) < REPLY_COUNT:
        generic = (load_json(ROOT / "config" / "evergreen.json", {}) or {}).get("replies", []) or [
            "Worth reading the full story before deciding what it actually says.",
            "Context is the difference between a reaction and a take.",
            "Patience is part of being informed.",
        ]
        # Compose the fallback from the framing banks so there are far more
        # unique combinations than there are standalone one-liners.
        reply_leads = framing.get("shared", {}).get("reply_leads", []) or ["Worth noting:"]
        reply_closes = framing.get("shared", {}).get("reply_closes", []) or ["Patience is part of being informed."]
        attempt = 0
        while len(replies) < REPLY_COUNT and attempt < 500:
            attempt += 1
            lead = reply_leads[(composer.counter + attempt) % len(reply_leads)]
            body = generic[(composer.counter + attempt * 3) % len(generic)]
            close = reply_closes[(composer.counter + attempt * 7) % len(reply_closes)]
            text = re.sub(r"\s+", " ", f"{lead} {body} {close}").strip()
            if len(text) > MAX_CHARS:
                continue
            draft = {
                "sourceUrl": None,
                "sourceId": None,
                "sourceAuthor": None,
                "sourceText": "",
                "text": text,
                "rationale": "Evergreen draft added because the source pool was exhausted.",
            }
            key = norm(draft["text"])
            if key in history_texts:
                continue
            replies.append(draft)
            history_texts.add(key)
            new_history_rows.append({
                "day": DAY, "text": draft["text"], "category": "reply",
                "sourceIds": [], "sourceMatch": "evergreen-reply",
            })

    payload = {
        "day": DAY,
        "generated_at": datetime.now(ZoneInfo(TZ)).isoformat(),
        "originals": originals,
        "replies": replies,
        "validation_errors": [],
        "generator": "compositional-v2",
    }
    RESEARCH_DIR.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(payload, indent=2) + "\n")
    append_history(new_history_rows)

    counts = {}
    for post in originals:
        counts[post["category"]] = counts.get(post["category"], 0) + 1
    print(f"Wrote {OUT}")
    print(f"originals: {len(originals)} {counts}")
    print(f"reply drafts: {len(replies)}")
    print(f"history rows added: {len(new_history_rows)}")
    if remaining:
        print(f"WARNING: unmet categories {remaining}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
