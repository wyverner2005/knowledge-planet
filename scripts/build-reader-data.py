#!/usr/bin/env python3
"""Generate assets/js/medical-reader-data.js from actual notes/*.html and index.html."""
import json
import os
import re
import subprocess
from pathlib import Path
from bs4 import BeautifulSoup

ROOT = Path(__file__).resolve().parents[1]
HOME_PATH = ROOT / "index.html"
OUT_PATH = ROOT / "assets" / "js" / "medical-reader-data.js"

# Canonical V2 specialties (only non-empty ones will be shown on home)
V2_SPECIALTIES = [
    {"id": "cardiology", "name": "心臟血管", "en": "Cardiology"},
    {"id": "endocrinology", "name": "內分泌代謝", "en": "Endocrinology & Metabolism"},
    {"id": "nephrology", "name": "腎臟醫學", "en": "Nephrology"},
    {"id": "infectious-diseases", "name": "感染症與疫苗", "en": "Infectious Diseases & Vaccines"},
    {"id": "hematology", "name": "血液腫瘤", "en": "Hematology & Oncology"},
    {"id": "geriatrics", "name": "老年醫學", "en": "Geriatrics"},
    {"id": "family-medicine", "name": "家庭醫學與預防醫學", "en": "Family & Preventive Medicine"},
    {"id": "clinical-pharmacology", "name": "臨床藥理", "en": "Clinical Pharmacology"},
    {"id": "other", "name": "其他專科", "en": "Other Specialties"},
]

# Explicit mapping enhancements based on actual article content
NEPHROLOGY_SLUGS = {
    "kdigo-2027-ckd-drug-therapy-draft",
    "esc-era-cvd-ckd-2026",
    "sglt2i-perioperative-spaqi-2026",
    "primary-care-chronic-disease-integrated-care",
}

FAMILY_MED_SLUGS = {
    "primary-care-chronic-disease-integrated-care",
    "diabetes-social-determinants-social-prescribing",
    "dementia-prevention-and-care",
    "hrv-exercise-recovery-guide",
    "sweeteners-and-type-2-diabetes",
    "hba1c-and-glucose-variability",
    "adult-insomnia-pharmacotherapy",
    "wound-healing-basic-principles-uptodate",
    "wound-dressing-selection-guide",
    "llm-clinical-application-limits",
    "shingrix-recombinant-zoster-vaccine",
    "capvaxive-pcv21",
    "live-attenuated-vaccines-immunocompromised",
}

GUIDELINE_SLUGS = {
    "ada-2027-introduction-methodology",
    "ada-2027-glycemic-pharmacotherapy",
    "ensitrelvir-pep-clinical-guide",
    "kdigo-2027-ckd-drug-therapy-draft",
    "sglt2i-perioperative-spaqi-2026",
    "live-attenuated-vaccines-immunocompromised",
    "sexually-transmitted-infections-management",
    "acc-aha-lipid-management-2026",
    "esc-era-cvd-ckd-2026",
    "blood-pressure-lowering-cardiovascular-risk-2026",
    "adult-acute-myeloid-leukemia",
    "adult-insomnia-pharmacotherapy",
    "nhi-hepatitis-c-daa-coverage-2026-12",
    "nhi-lipid-lowering-coverage-2026-12",
    "inclisiran-nhi-coverage",
    "shingrix-recombinant-zoster-vaccine",
    "capvaxive-pcv21",
    "wound-dressing-selection-guide",
    "wound-healing-basic-principles-uptodate",
}

# Related medical tools mapping (real links on medical-tools.html)
TOOL_LINKS = {
    "steroids": {"title": "全身性類固醇劑量換算", "href": "medical-tools.html#steroids"},
    "a1c": {"title": "HbA1c → 估算平均血糖（eAG）", "href": "medical-tools.html#a1c"},
    "cv": {"title": "血糖變異係數（CV）計算", "href": "medical-tools.html#cv"},
    "cgvhd": {"title": "慢性 GVHD NIH 八大器官評分", "href": "medical-tools.html#cgvhd"},
}

ARTICLE_TOOLS = {
    "systemic-corticosteroids": ["steroids"],
    "rs3pe": ["steroids"],
    "cgvhd-manifestations-and-diagnosis": ["cgvhd", "steroids"],
    "cgvhd-treatment-and-targeted-evidence": ["cgvhd", "steroids"],
    "hba1c-and-glucose-variability": ["a1c", "cv"],
    "diabetes-social-determinants-social-prescribing": ["a1c", "cv"],
    "sweeteners-and-type-2-diabetes": ["a1c"],
    "primary-care-chronic-disease-integrated-care": ["a1c", "cv"],
    "kdigo-2027-ckd-drug-therapy-draft": ["a1c"],
    "sglt2i-perioperative-spaqi-2026": ["a1c"],
    "incretin-therapies-and-skin-disease": ["a1c"],
    "live-attenuated-vaccines-immunocompromised": ["steroids"],
}

# Domain-aware affinity groups for high-quality related articles (3-5 real articles)
AFFINITY_GROUPS = [
    {"kdigo-2027-ckd-drug-therapy-draft", "esc-era-cvd-ckd-2026", "sglt2i-perioperative-spaqi-2026", "primary-care-chronic-disease-integrated-care", "blood-pressure-lowering-cardiovascular-risk-2026", "acc-aha-lipid-management-2026"},
    {"acc-aha-lipid-management-2026", "nhi-lipid-lowering-coverage-2026-12", "inclisiran-nhi-coverage", "blood-pressure-lowering-cardiovascular-risk-2026", "esc-era-cvd-ckd-2026"},
    {"shingrix-recombinant-zoster-vaccine", "capvaxive-pcv21", "live-attenuated-vaccines-immunocompromised", "ensitrelvir-pep-clinical-guide", "baloxavir-vs-oseltamivir"},
    {"ensitrelvir-pep-clinical-guide", "baloxavir-vs-oseltamivir", "sexually-transmitted-infections-management", "nhi-hepatitis-c-daa-coverage-2026-12", "live-attenuated-vaccines-immunocompromised"},
    {"adult-acute-myeloid-leukemia", "aml-clinical-features-and-diagnosis", "cgvhd-manifestations-and-diagnosis", "cgvhd-treatment-and-targeted-evidence", "live-attenuated-vaccines-immunocompromised", "shingrix-recombinant-zoster-vaccine"},
    {"hba1c-and-glucose-variability", "diabetes-social-determinants-social-prescribing", "sweeteners-and-type-2-diabetes", "incretin-therapies-and-skin-disease", "sglt2i-perioperative-spaqi-2026", "primary-care-chronic-disease-integrated-care"},
    {"wound-healing-basic-principles-uptodate", "wound-dressing-selection-guide", "diabetes-social-determinants-social-prescribing", "dementia-prevention-and-care", "primary-care-chronic-disease-integrated-care"},
    {"dementia-prevention-and-care", "adult-insomnia-pharmacotherapy", "rs3pe", "primary-care-chronic-disease-integrated-care", "wound-healing-basic-principles-uptodate"},
    {"systemic-corticosteroids", "rs3pe", "cgvhd-treatment-and-targeted-evidence", "live-attenuated-vaccines-immunocompromised", "incretin-therapies-and-skin-disease"},
    {"hrv-exercise-recovery-guide", "adult-insomnia-pharmacotherapy", "blood-pressure-lowering-cardiovascular-risk-2026", "primary-care-chronic-disease-integrated-care"},
    {"llm-clinical-application-limits", "primary-care-chronic-disease-integrated-care", "diabetes-social-determinants-social-prescribing"},
]


def get_git_date(rel_path: str) -> str:
    try:
        dt = subprocess.check_output(
            ["git", "log", "-1", "--format=%cs", "--", rel_path],
            cwd=str(ROOT),
            text=True,
        ).strip()
        return dt or "2026-12-09"
    except Exception:
        return "2026-12-09"


def main():
    home_soup = BeautifulSoup(HOME_PATH.read_text(encoding="utf-8"), "utf-8" if False else "html.parser")
    articles = []

    for li in home_soup.select("#notes > li"):
        a = li.find("a")
        if not a:
            continue
        href = a.get("href", "").strip()
        if not href.startswith("notes/") or not (ROOT / href).is_file():
            continue
        slug = Path(href).stem
        old_cats = [c for c in li.get("data-categories", "").split() if c]
        tag = a.select_one(".tag").get_text(strip=True) if a.select_one(".tag") else ""
        title = a.select_one("h2").get_text(strip=True) if a.select_one("h2") else slug
        summary = a.select_one(".summary").get_text(strip=True) if a.select_one(".summary") else ""
        keywords_raw = a.get("data-keywords", "")
        keywords = [k.strip() for k in keywords_raw.split(",") if k.strip()]

        # Inspect actual note HTML for thumbnail, word count / reading time, and existing related links
        note_soup = BeautifulSoup((ROOT / href).read_text(encoding="utf-8"), "html.parser")
        imgs = [
            img.get("src", "").strip()
            for img in note_soup.find_all("img")
            if img.get("src") and not img.get("src", "").startswith("data:")
        ]
        thumb = ""
        if imgs:
            src = imgs[0]
            if src.startswith("../"):
                thumb = src[3:]
            elif src.startswith("http"):
                thumb = src
            elif not src.startswith("notes/"):
                thumb = "notes/" + src
            else:
                thumb = src
            # verify local file exists
            if not thumb.startswith("http") and not (ROOT / thumb).is_file():
                thumb = ""

        # Compute estimated reading time (Chinese chars / 380 + English words / 200)
        main_el = note_soup.find("main") or note_soup.find("body")
        plain_text = main_el.get_text(" ", strip=True) if main_el else ""
        zh_chars = len(re.findall(r"[\u4e00-\u9fff]", plain_text))
        en_words = len(re.findall(r"[A-Za-z0-9]+", plain_text))
        read_mins = max(3, round(zh_chars / 380 + en_words / 220))

        # Map to V2 specialties
        v2_specs = []
        for c in old_cats:
            if c in ("cardiology", "endocrinology", "infectious-diseases", "hematology", "geriatrics", "clinical-pharmacology"):
                if c not in v2_specs:
                    v2_specs.append(c)
        if slug in NEPHROLOGY_SLUGS and "nephrology" not in v2_specs:
            v2_specs.insert(0, "nephrology")
        if slug in FAMILY_MED_SLUGS and "family-medicine" not in v2_specs:
            v2_specs.append("family-medicine")
        other_old = [c for c in old_cats if c in ("dermatology", "nutrition", "rheumatology", "neurology", "sleep-medicine", "gastroenterology")]
        if other_old and "other" not in v2_specs:
            v2_specs.append("other")
        if not v2_specs:
            v2_specs.append("other")

        # Existing related slugs inside article
        existing_related = []
        for rel_a in note_soup.select(".kp-related a[href], #related-articles a[href]"):
            rh = rel_a.get("href", "").strip()
            if rh.endswith(".html") and not rh.startswith("http"):
                rslug = Path(rh.split("#")[0]).stem
                if rslug != slug and rslug not in existing_related:
                    existing_related.append(rslug)

        articles.append({
            "slug": slug,
            "path": href,
            "title": title,
            "summary": summary,
            "tag": tag,
            "updated": get_git_date(href),
            "readMins": read_mins,
            "thumb": thumb,
            "specialties": v2_specs,
            "oldCategories": old_cats,
            "keywords": keywords,
            "isGuideline": slug in GUIDELINE_SLUGS,
            "tools": [TOOL_LINKS[t] for t in ARTICLE_TOOLS.get(slug, []) if t in TOOL_LINKS],
            "_existingRelated": existing_related,
        })

    slug_set = {a["slug"] for a in articles}
    by_slug = {a["slug"]: a for a in articles}

    # Build 4 real related articles per note
    for a in articles:
        s = a["slug"]
        scores = {}
        # Boost existing related links
        for r in a["_existingRelated"]:
            if r in slug_set and r != s:
                scores[r] = scores.get(r, 0) + 10
        # Boost affinity groups
        for grp in AFFINITY_GROUPS:
            if s in grp:
                for r in grp:
                    if r in slug_set and r != s:
                        scores[r] = scores.get(r, 0) + 6
        # Boost shared specialties & keywords
        my_specs = set(a["specialties"])
        my_kw = {k.lower() for k in a["keywords"]}
        for b in articles:
            bs = b["slug"]
            if bs == s:
                continue
            shared_specs = len(my_specs & set(b["specialties"]))
            shared_kw = len(my_kw & {k.lower() for k in b["keywords"]})
            if shared_specs or shared_kw:
                scores[bs] = scores.get(bs, 0) + shared_specs * 2 + shared_kw * 2
        ranked = sorted(scores.items(), key=lambda x: (-x[1], by_slug[x[0]]["updated"] < "2026-12-01", x[0]))
        a["related"] = [r for r, _ in ranked[:4]]
        del a["_existingRelated"]

    # Filter specialties to only those with >= 1 article
    used_specs = {sp for a in articles for sp in a["specialties"]}
    active_specialties = [sp for sp in V2_SPECIALTIES if sp["id"] in used_specs]

    payload = {
        "version": "2.0.0",
        "specialties": active_specialties,
        "articles": articles,
    }
    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUT_PATH.write_text(
        "/* Auto-generated Knowledge Planet V2 Catalog */\nwindow.KP_READER_DATA = "
        + json.dumps(payload, ensure_ascii=False, indent=2)
        + ";\n",
        encoding="utf-8",
    )
    print(f"Wrote {OUT_PATH} with {len(articles)} articles and {len(active_specialties)} active specialties.")
    for sp in active_specialties:
        cnt = sum(1 for a in articles if sp["id"] in a["specialties"])
        print(f"  - {sp['name']} ({sp['id']}): {cnt}")


if __name__ == "__main__":
    main()
