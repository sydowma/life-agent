import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ExtractedDocument {
  format: string;
  text: string;
  pages?: number;
  ocrUsed?: boolean;
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".heic", ".tiff", ".tif", ".bmp"]);
const WORD_EXTS = new Set([".docx", ".doc", ".rtf", ".odt"]);

function runMacVisionOcr(imagePaths: string[]): string {
  if (process.platform !== "darwin" || imagePaths.length === 0) return "";
  const swiftCode = `
import Foundation
import Vision
import AppKit

let args = Array(CommandLine.arguments.dropFirst())
var outputs: [String] = []
for (idx, filePath) in args.enumerated() {
    guard let img = NSImage(contentsOfFile: filePath),
          let tiff = img.tiffRepresentation,
          let rep = NSBitmapImageRep(data: tiff),
          let cg = rep.cgImage else { continue }
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = .accurate
    req.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
    req.usesLanguageCorrection = true
    let handler = VNImageRequestHandler(cgImage: cg, options: [:])
    try? handler.perform([req])
    let lines = (req.results ?? []).compactMap { $0.topCandidates(1).first?.string }
    if args.count > 1 {
        outputs.append("--- Page \\(idx + 1) (OCR) ---\\n" + lines.joined(separator: "\\n"))
    } else {
        outputs.append(lines.joined(separator: "\\n"))
    }
}
print(outputs.joined(separator: "\\n\\n"))
`;
  const res = spawnSync("swift", ["-e", swiftCode, ...imagePaths], {
    encoding: "utf8",
    timeout: 25000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return res.status === 0 ? (res.stdout || "").trim() : "";
}

function extractPdf(filePath: string): ExtractedDocument {
  // 1. Primary: Python PyMuPDF (fitz) or pypdf — fast, handles CJK cleanly, renders pages for OCR if scanned
  const pyScript = `
import json, sys, os, tempfile
fp = sys.argv[1]
out = {"text": "", "pages": 0, "ocrImages": []}
try:
    import fitz
    doc = fitz.open(fp)
    if doc.is_encrypted:
        doc.authenticate("")
    out["pages"] = len(doc)
    max_pages = min(len(doc), 25)
    parts = []
    for i in range(max_pages):
        t = doc[i].get_text("text").strip()
        if t:
            parts.append(f"--- Page {i + 1}/{len(doc)} ---\\n{t}")
    text = "\\n\\n".join(parts).strip()
    out["text"] = text
    # If text is near-empty (scanned PDF), render up to 12 pages to PNG for local Vision OCR
    if len(text) < 25 and len(doc) > 0:
        tmp = tempfile.mkdtemp(prefix="life-agent-pdf-ocr-")
        imgs = []
        for i in range(min(len(doc), 12)):
            pix = doc[i].get_pixmap(dpi=160)
            p = os.path.join(tmp, f"page-{i + 1}.png")
            pix.save(p)
            imgs.append(p)
        out["ocrImages"] = imgs
        out["ocrTmpDir"] = tmp
    print(json.dumps(out, ensure_ascii=False))
    sys.exit(0)
except ImportError:
    pass

try:
    from pypdf import PdfReader
    reader = PdfReader(fp)
    out["pages"] = len(reader.pages)
    parts = []
    for i, page in enumerate(reader.pages[:20]):
        t = (page.extract_text() or "").strip()
        if t:
            parts.append(f"--- Page {i + 1}/{len(reader.pages)} ---\\n{t}")
    out["text"] = "\\n\\n".join(parts).strip()
    print(json.dumps(out, ensure_ascii=False))
    sys.exit(0)
except ImportError:
    sys.exit(2)
`;
  const pyRes = spawnSync("python3", ["-c", pyScript, filePath], {
    encoding: "utf8",
    timeout: 20000,
    maxBuffer: 8 * 1024 * 1024,
  });

  if (pyRes.status === 0 && pyRes.stdout.trim()) {
    try {
      const parsed = JSON.parse(pyRes.stdout.trim()) as {
        text: string;
        pages: number;
        ocrImages?: string[];
        ocrTmpDir?: string;
      };
      if (parsed.text) {
        return { format: "pdf", text: parsed.text, pages: parsed.pages, ocrUsed: false };
      }
      if (parsed.ocrImages && parsed.ocrImages.length > 0) {
        try {
          const ocrText = runMacVisionOcr(parsed.ocrImages);
          if (ocrText) {
            return { format: "pdf (scanned OCR)", text: ocrText, pages: parsed.pages, ocrUsed: true };
          }
        } finally {
          if (parsed.ocrTmpDir) fs.rmSync(parsed.ocrTmpDir, { recursive: true, force: true });
        }
      }
      return {
        format: "pdf",
        text: "(PDF contains no extractable text)",
        pages: parsed.pages,
        ocrUsed: false,
      };
    } catch {
      // fall through
    }
  }

  // 2. Fallback: pdftotext CLI
  const pdfToText = spawnSync("pdftotext", ["-layout", filePath, "-"], {
    encoding: "utf8",
    timeout: 15000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (!pdfToText.error && pdfToText.status === 0 && pdfToText.stdout.trim()) {
    return { format: "pdf", text: pdfToText.stdout.trim(), ocrUsed: false };
  }

  // 3. Fallback: macOS native Swift PDFKit
  if (process.platform === "darwin") {
    const swiftRes = spawnSync(
      "swift",
      [
        "-e",
        'import Foundation; import PDFKit; guard let doc = PDFDocument(url: URL(fileURLWithPath: CommandLine.arguments[1])) else { exit(1) }; print(doc.string ?? "")',
        filePath,
      ],
      { encoding: "utf8", timeout: 20000, maxBuffer: 8 * 1024 * 1024 },
    );
    if (!swiftRes.error && swiftRes.status === 0) {
      return { format: "pdf", text: (swiftRes.stdout || "").trim() || "(PDF empty)", ocrUsed: false };
    }
  }

  throw new Error("PDF extraction unavailable (install PyMuPDF/pypdf or pdftotext)");
}

function extractWordOrRtf(filePath: string, ext: string): ExtractedDocument {
  if (process.platform === "darwin") {
    const res = spawnSync("textutil", ["-convert", "txt", "-stdout", filePath], {
      encoding: "utf8",
      timeout: 15000,
      maxBuffer: 8 * 1024 * 1024,
    });
    if (!res.error && res.status === 0) {
      return { format: ext.slice(1), text: (res.stdout || "").trim() };
    }
  }
  if (ext === ".docx") {
    const pyScript = `
import sys, zipfile, xml.etree.ElementTree as ET
with zipfile.ZipFile(sys.argv[1]) as z:
    xml = z.read("word/document.xml")
root = ET.fromstring(xml)
ns = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main"}
paras = []
for p in root.findall(".//w:p", ns):
    texts = [t.text for t in p.findall(".//w:t", ns) if t.text]
    if texts:
        paras.append("".join(texts))
print("\\n".join(paras))
`;
    const pyRes = spawnSync("python3", ["-c", pyScript, filePath], { encoding: "utf8", timeout: 15000 });
    if (pyRes.status === 0) return { format: "docx", text: (pyRes.stdout || "").trim() };
  }
  throw new Error(`Unable to extract text from ${ext} file`);
}

function extractXlsx(filePath: string): ExtractedDocument {
  const pyScript = `
import sys, zipfile, xml.etree.ElementTree as ET
with zipfile.ZipFile(sys.argv[1]) as z:
    shared = []
    if "xl/sharedStrings.xml" in z.namelist():
        sr = ET.fromstring(z.read("xl/sharedStrings.xml"))
        for si in sr.findall(".//{http://schemas.openxmlformats.org/spreadsheetml/2006/main}si"):
            shared.append("".join(t.text or "" for t in si.findall(".//{http://schemas.openxmlformats.org/spreadsheetml/2006/main}t")))
    sheets = sorted(n for n in z.namelist() if n.startswith("xl/worksheets/sheet") and n.endswith(".xml"))
    out = []
    for idx, name in enumerate(sheets[:8]):
        root = ET.fromstring(z.read(name))
        rows = []
        for row in root.findall(".//{http://schemas.openxmlformats.org/spreadsheetml/2006/main}row")[:150]:
            vals = []
            for c in row.findall("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}c"):
                t = c.attrib.get("t")
                v = c.find("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}v")
                if v is None or v.text is None:
                    is_el = c.find("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}is")
                    vals.append("".join(x.text or "" for x in is_el.iter()) if is_el is not None else "")
                elif t == "s":
                    i = int(v.text)
                    vals.append(shared[i] if 0 <= i < len(shared) else v.text)
                else:
                    vals.append(v.text)
            if any(v.strip() for v in vals):
                rows.append(" | ".join(vals))
        out.append(f"--- Sheet {idx + 1} ({name}) ---\\n" + "\\n".join(rows))
print("\\n\\n".join(out))
`;
  const res = spawnSync("python3", ["-c", pyScript, filePath], {
    encoding: "utf8",
    timeout: 15000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (res.status !== 0) throw new Error(`Failed to parse xlsx: ${(res.stderr || "").trim()}`);
  return { format: "xlsx", text: (res.stdout || "").trim() };
}

function extractPptx(filePath: string): ExtractedDocument {
  const pyScript = `
import sys, zipfile, re, xml.etree.ElementTree as ET
with zipfile.ZipFile(sys.argv[1]) as z:
    slides = sorted(
        (n for n in z.namelist() if re.match(r"^ppt/slides/slide\\d+\\.xml$", n)),
        key=lambda s: int(re.search(r"(\\d+)", s).group(1)),
    )
    out = []
    for idx, name in enumerate(slides[:40]):
        root = ET.fromstring(z.read(name))
        texts = [el.text.strip() for el in root.iter() if el.tag.endswith("}t") and el.text and el.text.strip()]
        if texts:
            out.append(f"--- Slide {idx + 1}/{len(slides)} ---\\n" + "\\n".join(texts))
print("\\n\\n".join(out))
`;
  const res = spawnSync("python3", ["-c", pyScript, filePath], {
    encoding: "utf8",
    timeout: 15000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (res.status !== 0) throw new Error(`Failed to parse pptx: ${(res.stderr || "").trim()}`);
  return { format: "pptx", text: (res.stdout || "").trim() };
}

/**
 * Extracts readable text from common rich document formats (.pdf with scanned-OCR fallback,
 * .docx/.doc/.rtf/.odt, .xlsx, .pptx, and images via local macOS Vision OCR).
 * Returns null for ordinary plain-text files so callers can read UTF-8 directly.
 */
export function extractRichDocument(filePath: string): ExtractedDocument | null {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".pdf") return extractPdf(filePath);
  if (WORD_EXTS.has(ext)) return extractWordOrRtf(filePath, ext);
  if (ext === ".xlsx") return extractXlsx(filePath);
  if (ext === ".pptx") return extractPptx(filePath);
  if (IMAGE_EXTS.has(ext)) {
    const ocrText = runMacVisionOcr([filePath]);
    return {
      format: `image (${ext.slice(1)} OCR)`,
      text: ocrText || "(No text recognized in image)",
      ocrUsed: true,
    };
  }
  return null;
}

export function isRichDocumentExt(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ext === ".pdf" || ext === ".xlsx" || ext === ".pptx" || WORD_EXTS.has(ext) || IMAGE_EXTS.has(ext);
}
