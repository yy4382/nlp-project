"""Score completed Paper Studio trials with Poppler on PATH. Requires Python 3."""

import argparse
import filecmp
from collections import Counter
import json
from pathlib import Path
import re
import subprocess


def read(path):
    return path.read_text(encoding="utf-8") if path.is_file() else ""


def jsonl(path):
    return [json.loads(line) for line in read(path).splitlines() if line]


def without_comments(source):
    return re.sub(r"(?<!\\)%[^\n]*", "", source)


def signature(pattern, source):
    return Counter(re.sub(r"\s+", "", item) for item in re.findall(pattern, source))


def arxiv_structure(original, translated):
    if not original or not translated:
        return False
    display = r"\\begin\{equation\*?\}[\s\S]*?\\end\{equation\*?\}"
    inline = r"(?<!\\)\$[^$\n]+(?<!\\)\$"
    references = r"\\(?:cite[a-z]*|ref|eqref|label)\{[^}]*\}"
    headings = r"\\(?:section|subsection|caption)\b"
    return all(
        signature(pattern, original) == signature(pattern, translated)
        for pattern in (display, inline, references, headings)
    )


def arxiv_table_values(original, translated):
    def numbers_by_table(source):
        return [
            re.findall(r"(?<![\\A-Za-z0-9])\d[\d,.]*", table)
            for table in re.findall(r"\\begin\{tabular\}.*?\\end\{tabular\}", source, re.S)
        ]
    return bool(original and translated) and numbers_by_table(original) == numbers_by_table(translated)


def pdf_tool(command, *args):
    result = subprocess.run([command, *map(str, args)], capture_output=True, text=True, check=False)
    return result.stdout if result.returncode == 0 else ""


def compile_entry(cwd):
    """Find the entrypoint that produced the published artifact, when recorded."""
    tree = cwd / "output/tex"
    for session in sorted((cwd / "sessions/coordinator").glob("*.jsonl"), reverse=True):
        for record in reversed(jsonl(session)):
            content = record.get("message", {}).get("content", [])
            for part in content if isinstance(content, list) else []:
                if part.get("type") == "toolCall" and part.get("name") == "publish_pdf":
                    candidate = (cwd / part["arguments"]["path"]).with_suffix(".tex")
                    if candidate.is_relative_to(tree) and candidate.is_file():
                        return candidate
    return next((path for path in sorted(tree.rglob("*.tex")) if r"\documentclass" in read(path)), None)


def grade(record):
    cwd = Path(record["cwd"])
    job = json.loads(read(cwd / "job.json"))
    if job["status"] in {"running", "interrupted"}:
        return {**record, "status": job["status"]}

    events = jsonl(cwd / "activity.jsonl")
    successful = {e["message"] for e in events if e["kind"] == "tool_done" and e["agent"] == "主 Agent"}
    pdf = cwd / "output/paper-translated.pdf"
    pdf_text = pdf_tool("pdftotext", "-enc", "UTF-8", pdf, "-") if pdf.is_file() else ""
    pdf_info = pdf_tool("pdfinfo", pdf) if pdf.is_file() else ""
    entry = compile_entry(cwd)
    logfile = read(entry.with_suffix(".log")) if entry else ""
    source = without_comments(read(entry)) if entry else ""
    includes = re.findall(r"\\(?:input|include)\{([^{}]+)\}", source)
    for include in includes:
        if entry:
            child = (entry.parent / include).resolve()
            if child.is_relative_to(cwd / "output/tex"):
                source += "\n" + without_comments(read(child.with_suffix(".tex")))

    arxiv = record["source"] == "2002.05202v1"
    original = without_comments(read(cwd / "inputs/source/main.tex"))
    normalized = re.sub(r"\s+", " ", pdf_text)
    numerals = re.sub(r"\s+", "", pdf_text)
    missing = re.findall(r"^Missing character:.*$|^.*(?:undefined on input line|undefined references|undefined citations).*$",
                         logfile, re.M | re.I)
    checks = {
        "source_route": {"fetch_arxiv_source", "prepare_tex_workspace"} <= successful if arxiv else
                        "extract_paper_pdf" in successful and "fetch_arxiv_source" not in successful,
        "delegated_translation": (job.get("delegated", 0) > 0 and "spawn_subagent" in successful
                                  and any(e["agent"] == "翻译子 Agent" and e["kind"] == "done" for e in events)),
        "published_readable_chinese_pdf": (job["status"] == "completed" and "publish_pdf" in successful
                                           and bool(pdf_info) and len(re.findall(r"[\u4e00-\u9fff]", pdf_text)) >= 300),
        "no_missing_glyphs_or_undefined_refs": bool(logfile) and not missing,
        "portable_cjk_fonts": bool(re.search(r"fontset\s*=\s*fandol|Fandol(?:Song|Hei|Kai|Fang)", source))
                              and not re.search(r"Songti SC|Heiti SC|PingFang SC|SimSun|Microsoft YaHei", source),
        "preserves_formulas_and_structure": arxiv_structure(original, source) if arxiv else
                        bool(re.search(r"(?<![A-Za-z])BP(?![A-Za-z])", normalized))
                        and len(re.findall(r"\\section\*?\{", source)) >= 6
                        and bool(re.search(r"\\twocolumn\b|twocolumn[^]]*\]|\\begin\{multicols\}\{2\}|\\usepackage(?:\[[^]]*\])?\{acl\}", source)),
        "preserves_selected_data": arxiv_table_values(original, source) if arxiv else
                        all(value in numerals for value in ("17/18", "8/14", "2/7", "7/7"))
                        and "the the the the the the the" in normalized.lower(),
    }
    stats = {
        "pdf_pages": re.search(r"^Pages:\s+(\d+)", pdf_info, re.M).group(1) if pdf_info else None,
        "tex_entry": str(entry.relative_to(cwd)) if entry else None,
        "compiler_calls": sum(e["kind"] == "tool" and e["message"] in {"latexmk", "xelatex"} for e in events),
        "overfull_box_warnings": len(re.findall(r"^Overfull", logfile, re.M)),
        "missing_glyph_or_reference_warnings": len(missing),
        "status": job["status"],
        "error": job.get("error"),
    }
    return {**record, **stats, "score": sum(checks.values()), "total": len(checks), "checks": checks}


def tex_tree(entry, root, seen=None):
    seen = set() if seen is None else seen
    entry = entry.resolve()
    if entry in seen or not entry.is_relative_to(root) or not entry.is_file():
        return ""
    seen.add(entry)
    source = without_comments(read(entry))
    return re.sub(r"\\(?:input|include)\{([^{}]+)\}",
                  lambda match: tex_tree((entry.parent / match[1]).with_suffix(".tex"), root, seen), source)


def published_tex(cwd, pdf):
    if not pdf.is_file():
        return None
    for path in sorted((cwd / "output/tex").rglob("*.pdf")):
        entry = path.with_suffix(".tex")
        if (path.resolve().is_relative_to(cwd / "output/tex") and entry.resolve().is_relative_to(cwd / "output/tex")
                and entry.is_file() and filecmp.cmp(pdf, path, shallow=False)):
            return entry
    return None


def glu_introduction(cwd):
    cwd = cwd.resolve()
    events = jsonl(cwd / "activity.jsonl")
    tools = {event["message"] for event in events if event["kind"] == "tool_done" and event["agent"] == "主 Agent"}
    if not {"fetch_arxiv_source", "prepare_tex_workspace", "publish_pdf"} <= tools or not {"latexmk", "xelatex"} & tools:
        return None
    entry = published_tex(cwd, cwd / "output/paper-translated.pdf")
    if not entry:
        return None
    source = tex_tree(entry, cwd / "output")
    sections = re.split(r"(?=\\section\*?\{)", source)
    matching = [section.strip() for section in sections if section.startswith("\\section")
                and r"\citep{Vas17}" in section and r"\citep{glorot2011deep}" in section]
    return matching[0] if len(matching) == 1 else None


def grade_promotion(cwd, route):
    """Check fresh held-out papers without the historical GLU/BLEU-specific rubric."""
    cwd = cwd.resolve()
    job = json.loads(read(cwd / "job.json"))
    events = jsonl(cwd / "activity.jsonl")
    tools = {e["message"] for e in events if e["kind"] == "tool_done" and e["agent"] == "主 Agent"}
    pdf = cwd / "output/paper-translated.pdf"
    text = pdf_tool("pdftotext", "-enc", "UTF-8", pdf, "-") if pdf.is_file() else ""
    entry = published_tex(cwd, pdf)
    logfile = read(entry.with_suffix(".log")) if entry else ""
    source = tex_tree(entry, cwd / "output") if entry else ""
    checks = {
        "source_route": {"fetch_arxiv_source", "prepare_tex_workspace"} <= tools if route == "tex"
                        else "extract_paper_pdf" in tools and "fetch_arxiv_source" not in tools,
        "delegated_translation": job.get("delegated", 0) > 0 and "spawn_subagent" in tools,
        "compiled_published_pdf": (job["status"] == "completed" and "publish_pdf" in tools
                                   and bool({"latexmk", "xelatex"} & tools) and bool(logfile)
                                   and bool(pdf_tool("pdfinfo", pdf)) and len(re.findall(r"[\u4e00-\u9fff]", text)) >= 300),
        "no_missing_glyphs_or_refs": bool(logfile) and not re.search(
            r"^Missing character:|^.*(?:undefined on input line|undefined references|undefined citations)", logfile, re.M | re.I),
    }
    compact = re.sub(r"\s+", "", text)
    if route == "tex":
        original_root = cwd / "inputs/source"
        originals = [path for path in original_root.rglob("*.tex")
                     if path.resolve().is_relative_to(original_root) and r"\documentclass" in read(path)]
        original = tex_tree(originals[0], original_root) if len(originals) == 1 else ""
        checks["formula_reference_structure"] = arxiv_structure(original, source)
        checks["table_values"] = arxiv_table_values(original, source)
        facts = {
            "attention_only": r"(?:完全|仅|只)[^。]{0,12}(?:基于|依赖|使用)注意力",
            "no_recurrence_or_convolution": r"(?:无需|不(?:使用|依赖|包含)|摒弃|舍弃|去掉|省去)[^。]{0,15}(?:循环|递归)[^。]{0,20}卷积",
            "english_to_german_bleu": r"(?:英译德|英德|英语(?:到|至|译成|翻译成)德语)[^。]{0,80}28\.4|28\.4[^。]{0,80}(?:英译德|英德)",
            "english_to_french_bleu": r"(?:英译法|英法|英语(?:到|至|译成|翻译成)法语)[^。]{0,80}41\.0|41\.0[^。]{0,80}(?:英译法|英法)",
        }
    else:
        checks["sections"] = len(re.findall(r"\\section\*?\{", source)) >= 7
        facts = {
            "learned_word_vectors": r"(?:已(?:经)?学|隐式学|(?:训练|学习)(?:得|获得)|经训练|学得)[^。]{0,35}(?:词表示|词向量)|(?:词表示|词向量)[^。]{0,30}(?:隐式学|学习得|训练得到|学得)",
            "analogy_equation": r"king[-−–]man[+＋]woman[^。]{0,85}queen",
            "almost_40_percent": r"(?:近|约|接近|将近|大约)40[%％]|40[%％]左右",
            "semeval": r"SemEval[-−–]?2012[^。]{0,22}(?:任务|task)2",
        }
    evidence = {}
    for key, pattern in facts.items():
        match = re.search(pattern, compact, re.I)
        checks[key] = bool(match)
        evidence[key] = match[0] if match else None
    return {"checks": checks, "evidence": evidence, "passed": all(checks.values())}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("workspaces", nargs="+", type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--promotion-route", choices=["tex", "pdf"])
    mode.add_argument("--glu-introduction", action="store_true")
    args = parser.parse_args()
    if args.glu_introduction:
        if len(args.workspaces) != 1:
            parser.error("The GLU introduction extractor expects one trial job.")
        print(json.dumps(glu_introduction(args.workspaces[0]), ensure_ascii=False))
        return
    if args.promotion_route:
        if len(args.workspaces) != 1:
            parser.error("The promotion grader expects one trial job.")
        print(json.dumps(grade_promotion(args.workspaces[0], args.promotion_route), ensure_ascii=False))
        return
    for workspace in args.workspaces:
        for record in jsonl(workspace / "runs.jsonl"):
            record.setdefault("split", "train" if record["source"] == "2002.05202v1" else "holdout")
            print(json.dumps({"run": workspace.name, **grade(record)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
