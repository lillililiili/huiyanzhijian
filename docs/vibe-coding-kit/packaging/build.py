"""将已维护的 109 项知识资产和授权教材打包，生成可离线阅读的索引。"""
import argparse
import csv
import hashlib
import json
import os
import posixpath
import re
import shutil
import subprocess
import tempfile
import zipfile
from html import escape
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit

from lxml import html

HERE = Path(__file__).resolve().parent
KIT = HERE.parent
ROOT = KIT.parents[1]
ASSETS = KIT / "knowledge-assets"
START = "00_从这里开始.html"
VERSION = "1.0 · 2026-12-06"
GROUPS = {
    "P": ("提示词", "prompts", 16, "用指令产出纪要、方案和任务卡。"),
    "S": ("Skill 与方法", "skills", 15, "按场景调用技能，或打开对应检查表。"),
    "D": ("缺陷卡", "defects", 23, "从历史现象查触发条件与当前复验状态。"),
    "R": ("自动化回归", "regressions", 34, "查看测试输入、具体断言、工具和环境。"),
    "B": ("Bot、CI 与脚本", "automation", 9, "用样本运行检查，读清实际接入条件。"),
    "K": ("项目资料", "resources", 12, "查业务事实、设备依据、规则、配置和交付口径。"),
}
ROUTES = [
    ("开会与确认", "整理原话、待答项和设备依据。", ["P01", "S05", "P03", "K03"]),
    ("选 UI 与定交互", "比较代表页、登记改图理由，补齐状态。", ["P05", "K06", "P06", "S02"]),
    ("派工与开发", "拆页面和接口，约定并行边界。", ["P08", "S02", "S04", "K12"]),
    ("测模块与整体验收", "按旧错找反例，换只读角色独立回查。", ["D03", "R18", "R27", "R28", "S07"]),
    ("提测、发布与交接", "核候选版证据，写明现场待验项。", ["B01", "B07", "P16", "K09"]),
]
ROUTE_LABELS = {"P01":"记会议","S05":"定需求","P03":"问客户","K03":"核型号",
                "P05":"出比稿","K06":"记选版","P06":"定交互","S02":"拆契约",
                "P08":"发任务","S04":"查并发","K12":"排人手","D03":"读漏测案例",
                "R18":"验报警","R27":"查导出","R28":"走全链路","S07":"做对账",
                "B01":"跑提测","B07":"整理证据","P16":"交候选版","K09":"登记验收"}
LIB = {
    KIT / "团队Vibe_Coding研发规范与新人上手手册.md": "团队研发规范.md",
    KIT / "TASK_CARDS.template.md": "TASK_CARDS.template.md",
    KIT / "AGENTS.template.md": "AGENTS.template.md",
    ROOT / "docs/交付/新人开发实操手册_从会议需求到项目验收_慧眼智检.docx": "新人开发实操手册.docx",
    ROOT / "docs/交付/慧眼智检_工单到质量报告全链路测试员提示词.md": "全链路测试员原指令.md",
    ROOT / "docs/交付/慧眼智检_AI技术陪练提示词.md": "技术陪练原指令.md",
    ROOT / "docs/交付/慧眼智检_工单到质量报告全链路测试执行表.xlsx": "全链路测试执行表.xlsx",
}
SUBS = ["defects", "regressions", "skills", "prompts", "automation", "resources", "training"]
ID = re.compile(r"^([SDPRBK]\d\d)(?=[^a-zA-Z0-9]|$)")


def enc(s):
    return escape(str(s), quote=True)


def link(path, label, cls=""):
    return f'<a class="{cls}" href="{quote(str(path), safe="/#.-_")}">{enc(label)}</a>'


def page(title, body, level=0, script=False):
    prefix = "../" * level
    extras = f'<script src="{prefix}reader/filter.js" defer></script>' if script else ""
    return (f'<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
            f'<meta name="viewport" content="width=device-width,initial-scale=1">'
            f'<title>{enc(title)} · 慧眼智检</title><link rel="stylesheet" href="{prefix}reader/style.css">'
            f'{extras}</head><body><header class="mast"><div class="wrap">'
            f'{link(prefix + START,"慧眼智检　开发知识库","brand")}<span class="version">{VERSION}</span>'
            f'</div></header><main class="wrap">{body}</main></body></html>')


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def owner(asset, row):
    if "维护角色" in row:
        return row["维护角色"]
    prefix = asset[0]
    if prefix == "S":
        return "产品／设计负责人" if asset[1:] in ("01", "02", "05", "06", "09", "10", "11") else "主责开发与复核人"
    if prefix == "B":
        return {"B07":"验收负责人","B08":"测试负责人","B09":"带教负责人"}.get(asset, "集成或交付负责人")
    if prefix == "P":
        return "任务发起人与相应阶段复核人"
    return "测试负责人与模块开发"


def verification(asset, path):
    txt = path.read_text(encoding="utf-8")
    if asset[0] in "DR":
        section = re.search(r"^## (?:证据与验证范围|状态与依据)\s*\n+([^#\n][^\n]*)", txt, re.M)
        return section[1].strip() if section else "已核条目与证据；执行范围以卡内记录为准。"
    if asset[0] == "B":
        return "已跑本地成败样例；接入和工具实跑范围见 B 卡与自动化验证记录。"
    if asset[0] == "S":
        return "已核入口、依赖和引用。独立模块通过格式校验；方法试跑范围见技能验证记录。"
    if asset[0] == "P":
        return "指令、示例和人工验收点齐全；交付时由本次任务负责人复核 AI 输出。"
    return "项目依据可定位，卡内已给实例；项目配置、厂商参数和现场结论按各版本复核。"


def build(stage):
    catalog = json.loads((ASSETS / "catalog.json").read_text(encoding="utf-8"))
    for folder in SUBS:
        shutil.copytree(ASSETS / folder, stage / folder,
                        ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "node_modules", ".DS_Store"))
    shutil.copyfile(stage/"training/练习记录.md", stage/"training/我的练习记录.txt")
    library = stage / "随包教材"
    library.mkdir()
    aliases = {}
    for origin, target in LIB.items():
        shutil.copy2(origin, library / target)
        aliases[origin.resolve()] = (library / target).relative_to(stage).as_posix()
    reader = stage / "reader"
    reader.mkdir()
    for name in ("style.css", "filter.js"):
        shutil.copy2(HERE / name, reader / name)

    cards = {}
    article_names = {}
    paths = sorted(stage.rglob("*.md"))
    for file in paths:
        rel = file.relative_to(stage).as_posix()
        m = ID.match(file.stem)
        if m and file.parent.name == GROUPS[m[1][0]][1]:
            key = m[1]
            if key in cards:
                raise ValueError("重复编号 " + key)
            cards[key] = rel
        else:
            key = "note-" + hashlib.sha256(rel.encode()).hexdigest()[:12]
        article_names[rel] = f"reader/{key}.html"
    for prefix, (_, _, expected, _) in GROUPS.items():
        assert all(f"{prefix}{n:02d}" in cards for n in range(1, expected + 1))
    assert set(cards) == set(catalog) and len(cards) == 109

    def article(rel):
        return article_names.get(rel, rel)

    def id_link(key, label=None):
        return link(article(cards[key]), label or f'{key} {catalog[key]["名称"]}')

    def render():
        inputs = [{"key":f.relative_to(stage).as_posix(), "path":str(f)} for f in paths]
        with tempfile.TemporaryDirectory() as directory:
            src, dst = Path(directory) / "src.json", Path(directory) / "rendered.json"
            src.write_text(json.dumps(inputs, ensure_ascii=False), encoding="utf-8")
            shell = shutil.which("pwsh") or os.environ.get("POWERSHELL_EXE")
            if not shell:
                raise RuntimeError("重建阅读页需要 PowerShell 7（pwsh）。解压阅读不需要。")
            subprocess.run([shell, "-NoProfile", "-NonInteractive", "-File", str(HERE / "render.ps1"),
                            str(src), str(dst)], check=True)
            return json.loads(dst.read_text(encoding="utf-8-sig"))

    bodies = render()
    reverse_lib = {v:k for k,v in aliases.items()}
    ref_total = 0
    for rel, raw in bodies.items():
        parsed = html.fragment_fromstring(raw, create_parent="article")
        source_path = reverse_lib[rel] if rel in reverse_lib else ASSETS / rel
        raw_replacements = {}
        for node in parsed.xpath(".//script|.//iframe|.//object|.//style|.//link|.//embed"):
            node.drop_tree()
        for node in parsed.iter():
            for attr in list(node.attrib):
                if attr.lower().startswith("on"):
                    del node.attrib[attr]
        for node in parsed.xpath(".//a[@href]|.//img[@src]"):
            field = "src" if node.tag == "img" else "href"
            addr = node.get(field)
            if addr.startswith("#"):
                continue
            url = urlsplit(addr)
            relative = unquote(url.path)
            dest = (stage / rel).parent / relative
            repo_dest = (source_path.parent / relative).resolve()
            target = None
            if not url.scheme and not url.netloc and relative:
                if dest.resolve().is_relative_to(stage) and dest.exists():
                    target = dest.resolve().relative_to(stage).as_posix()
                else:
                    target = aliases.get(repo_dest)
            if target:
                node.set(field, "../" + quote(article(target), safe="/.-_") +
                         ("#" + quote(unquote(url.fragment)) if url.fragment else ""))
                if not dest.resolve().is_relative_to(stage) or not dest.is_file():
                    local = posixpath.relpath(target, posixpath.dirname(rel)) + ("#"+url.fragment if url.fragment else "")
                    raw_replacements[addr] = ("link", local)
            else:
                ref_total += 1
                reference = (repo_dest.relative_to(ROOT).as_posix() if repo_dest.is_relative_to(ROOT)
                             and not url.scheme else (relative if not url.scheme else addr))
                if not url.scheme:
                    raw_replacements[addr] = ("text", reference)
                if node.tag == "img":
                    node.tag = "span"
                    node.text = node.get("alt", "参考图")
                node.tag = "span"
                node.attrib.clear()
                node.set("class", "ref")
                note = html.Element("small")
                note.text = f"（仓库或外部出处：{reference}）"
                node.append(note)
        # 随包原件保持字节一致。新增卡的仓库专用链接在分发副本中改成出处文字。
        if raw_replacements and rel not in reverse_lib and not rel.startswith("skills/modules/"):
            card = stage / rel
            original = card.read_text(encoding="utf-8")
            def substitute(match):
                label, address = match.group(1), match.group(2)
                change = raw_replacements.get(address) or raw_replacements.get(quote(address,safe="/#.-_"))
                if not change:
                    url = urlsplit(address)
                    local_path = unquote(url.path)
                    original_target = (source_path.parent/local_path).resolve()
                    if (local_path and not url.scheme and not url.netloc and
                            not ((stage/rel).parent/local_path).exists() and original_target.is_relative_to(ROOT)):
                        if original_target in aliases:
                            change = ("link",posixpath.relpath(aliases[original_target],posixpath.dirname(rel)))
                        else:
                            change = ("text",original_target.relative_to(ROOT).as_posix())
                if not change:
                    return match[0]
                mode, value = change
                return f"[{label}]({value})" if mode == "link" else f"{label}（仓库出处：`{value}`）"
            portable = re.sub(r"\[([^\]\n]+)\]\(([^()\n]+)\)",substitute,original)
            if portable != original:
                card.write_text(portable,encoding="utf-8")

        # 在正文中直接跳到提及的编号；代码段和已有链接保留原意。
        def crossrefs(text, parent, preceding):
            if not text:
                return
            hits = [m for m in re.finditer(r"(?<![A-Z0-9])([PSDBRK]\d{2})(?![A-Z0-9])",text)
                    if m[1] in cards and cards[m[1]] != rel]
            if not hits:
                return
            if preceding is None:
                parent.text = text[:hits[0].start()]
                idx = 0
            else:
                preceding.tail = text[:hits[0].start()]
                idx = parent.index(preceding) + 1
            for i, hit in enumerate(hits):
                a = html.Element("a", href=hit[1]+".html")
                a.text = hit[1]
                a.tail = text[hit.end():hits[i+1].start() if i+1<len(hits) else len(text)]
                parent.insert(idx+i,a)
        for node in list(parsed.iter()):
            if node.tag in ("p","li","td","strong","em") and not any(a.tag in ("pre","code","a") for a in node.iterancestors()):
                original = list(node)
                crossrefs(node.text,node,None)
                for child in original:
                    crossrefs(child.tail,node,child)
        h1 = parsed.find(".//h1")
        title = h1.text_content() if h1 is not None else Path(rel).stem
        rawlink = link("../" + rel, "打开原文件")
        back = link("../" + START + "#catalog", "返回资产目录")
        body = (f'<div class="crumb">{back}</div><article class="read">'
                + "".join(html.tostring(el,encoding="unicode") for el in parsed)
                + f'</article><div class="next">{back}{rawlink}</div>')
        (stage/article(rel)).write_text(page(title,body,1), encoding="utf-8")

    guide = article("training/第一次交付.md")
    usage = article("training/使用与维护.md")
    # 明确区分保存到仓库的成品、待外部接入的工作及客户签认状态。
    csv_file = stage / "109项资产与验收清单.csv"
    with csv_file.open("w", encoding="utf-8-sig", newline="") as out:
        fields = csv.writer(out)
        fields.writerow(["编号","名称","类型","优先级","维护角色","包内阅读入口","包内原文件","本次验证与范围"])
        for key, rel in sorted(cards.items()):
            row = catalog[key]
            fields.writerow([key,row["名称"],GROUPS[key[0]][0],row.get("优先级",""),owner(key,row),
                             article(rel),rel,verification(key,stage/rel)])
    blocks = []
    for key,(label,_,count,intro) in GROUPS.items():
        items = []
        for code,rel in sorted(cards.items()):
            if code[0] != key:
                continue
            title = catalog[code]["名称"]
            search = enc(f"{code} {title} {label} {catalog[code].get('优先级','')}".lower())
            items.append(f'<li data-find="{search}"><span class="id">{code}</span>{link(article(rel),title)}</li>')
        blocks.append(f'<section class="asset-group" data-group="{key}"><h3>{label}（{count}）</h3>'
                      f'<small>{intro}</small><ul class="asset-list">{"".join(items)}</ul></section>')
    routes = "".join(f'<article class="route"><h3>{enc(title)}</h3><p>{enc(tip)}</p>'
                     + " ".join(id_link(key,f"{ROUTE_LABELS[key]} {key}") for key in keys) + "</article>" for title,tip,keys in ROUTES)
    options = "".join(f'<option value="{k}">{v[0]}</option>' for k,v in GROUPS.items())
    friendly = {"TASK_CARDS.template.md":"团队任务卡模板","AGENTS.template.md":"新项目协作规则模板"}
    addons = "".join("<li>"+link(article("随包教材/"+name),friendly.get(name,name))+"</li>" for name in LIB.values())
    evidence = [("training/验证记录.md","本次验证与适用范围"),("automation/verification.md","Bot、CI 与脚本实跑记录")]
    addons += "".join("<li>"+link(article(path),label)+"</li>" for path,label in evidence if (stage/path).exists())
    body = (f'<section class="hero"><h1>新开发人员从这里开始</h1><p>先用一张归档报告走完需求、设计、派工、测试和验收。下次接到实际任务，再按阶段或编号找工具。</p>'
            f'<div class="buttons">{link(guide,"开始第一次交付","primary button")}{link(usage,"六类资产怎么用","button")}'
            f'{link("随包教材/新人开发实操手册.docx","打开 Word 手册","button")}'
            f'{link("training/我的练习记录.txt","打开练习记录","button")}{link("#catalog","查全部资产","button")}</div></section>'
            f'<section><h2>按当前任务选入口</h2><div class="routes">{routes}</div></section>'
            f'<section id="catalog"><h2>109 项资产目录</h2><div class="tools">'
            f'<label>搜索编号或名称<input id="q" type="search" placeholder="例如 D03、报警、采样"></label>'
            f'<label>类别<select id="type"><option value="">全部类别</option>{options}</select></label>'
            f'<span aria-live="polite" class="feedback" id="results">显示 109 项</span></div>{"".join(blocks)}</section>'
            f'<section><h2>随包教材与维护</h2><ul class="plainlist">{addons}'
            f'<li>{link(csv_file.name,"109 项资产与验收清单（Excel 可打开）")}</li></ul></section>')
    (stage/START).write_text(page("新开发人员从这里开始",body,script=True),encoding="utf-8")
    print(f"{len(cards)} 项，{len(bodies)} 篇阅读页，{ref_total} 处外部或项目出处转为文本。")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output",type=Path,required=True,help="输出 zip 文件的路径")
    args = parser.parse_args()
    destination = args.output.resolve()
    destination.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory() as name:
        stage = Path(name).resolve() / "bundle"
        stage.mkdir()
        build(stage)
        manifest = stage / "文件校验_SHA256.txt"
        sources = sorted(x for x in stage.rglob("*") if x.is_file())
        manifest.write_text("".join(digest(f)+"  "+f.relative_to(stage).as_posix()+"\n" for f in sources),encoding="utf-8")
        temp_zip = stage.parent / "bundle.zip"
        with zipfile.ZipFile(temp_zip,"w",compression=zipfile.ZIP_DEFLATED,compresslevel=8) as archive:
            for f in [stage/START] + [x for x in sources if x.name!=START] + [manifest]:
                archive.write(f,"慧眼智检新人知识资产/"+f.relative_to(stage).as_posix())
        shutil.copyfile(temp_zip,destination)
    print(f"{destination}  SHA-256 {digest(destination)}")


if __name__ == "__main__":
    main()
