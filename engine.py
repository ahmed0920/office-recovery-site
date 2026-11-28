import asyncio, base64, io, json, time, zipfile
import olefile, msoffcrypto
from pypdf import PdfReader, PdfWriter
from js import report, wantStop

OLE_MAGIC = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"
PATH = "/input.bin"
MAX_CANDIDATES = 1000000
SUFFIXES = ["", "123", "1234", "1", "12", "007", "00", "@123", "!", "2024", "2025", "2026"]
YEARS = [str(y) for y in range(1990, 2027)]


def detect_kind(path=PATH):
    with open(path, "rb") as f:
        head = f.read(8)
    if head.startswith(b"%PDF-"):
        return "pdf"
    if head.startswith(OLE_MAGIC):
        try:
            ole = olefile.OleFileIO(path)
            streams = ["/".join(p) for p in ole.listdir()]
            ole.close()
            if any("EncryptedPackage" in s for s in streams):
                return "office-modern"
            if any(s in ("WordDocument", "Workbook", "Book", "PowerPoint Document") for s in streams):
                return "office-legacy"
        except Exception:
            pass
    if head[:2] == b"PK":
        return "office-plain"
    return "unknown"


def leetify(s):
    table = str.maketrans({"a":"@", "A":"@", "e":"3", "E":"3", "i":"1", "I":"1", "o":"0", "O":"0", "s":"$", "S":"$"})
    return s.translate(table)


def build_candidates(raw, opts):
    bases, seen_b = [], set()
    for line in raw.splitlines():
        w = line.strip()
        if not w or len(w) > 64 or w in seen_b:
            continue
        seen_b.add(w)
        bases.append(w)
        if len(bases) >= 5000:
            break

    out, seen = [], set()
    def emit(x):
        if x and x not in seen:
            seen.add(x)
            out.append(x)

    def variants(w):
        v = [w]
        if opts.get("r_case", True):
            v += [w.lower(), w.upper(), w[:1].upper() + w[1:].lower()]
        if opts.get("r_leet", True):
            v += [leetify(x) for x in list(v)]
        r, s = [], set()
        for x in v:
            if x and x not in s:
                s.add(x)
                r.append(x)
        return r

    core = [variants(w) for w in bases]
    for vs in core:
        for x in vs:
            emit(x)
    if opts.get("r_suffix", True):
        for vs in core:
            for x in vs:
                for suf in SUFFIXES[1:]:
                    emit(x + suf)
    if opts.get("r_years", False):
        for vs in core:
            for x in vs:
                for y in YEARS:
                    emit(x + y)
    return out[:MAX_CANDIDATES]


# Verification decrypts the file with msoffcrypto's public API and checks
# that the result is a real Office document, avoiding private helper names.

def valid_decrypted(data):
    if not data:
        return False
    if data.startswith(OLE_MAGIC):
        try:
            ole = olefile.OleFileIO(io.BytesIO(data))
            streams = ["/".join(p) for p in ole.listdir()]
            ole.close()
            return any(s in ("WordDocument", "Workbook", "Book", "PowerPoint Document") for s in streams)
        except Exception:
            return False
    if data[:2] == b"PK":
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as z:
                return "[Content_Types].xml" in z.namelist()
        except Exception:
            return False
    return False


def check_office(password, kind):
    try:
        with open(PATH, "rb") as f:
            of = msoffcrypto.OfficeFile(f)
            of.load_key(password=password)
            out = io.BytesIO()
            of.decrypt(out)
            return valid_decrypted(out.getvalue())
    except Exception:
        return False


def check_pdf(reader, password):
    try:
        return bool(reader.decrypt(password))
    except Exception:
        return False


def decrypt_file(kind, password):
    if kind == "pdf":
        reader = PdfReader(PATH)
        if not reader.decrypt(password):
            raise ValueError("wrong password")
        w = PdfWriter()
        for page in reader.pages:
            w.add_page(page)
        out = io.BytesIO()
        w.write(out)
        return out.getvalue()
    out = io.BytesIO()
    with open(PATH, "rb") as f:
        of = msoffcrypto.OfficeFile(f)
        of.load_key(password=password)
        of.decrypt(out)
    data = out.getvalue()
    if not valid_decrypted(data):
        raise ValueError("invalid output")
    return data


async def attack(words_json, opts_json):
    words = json.loads(words_json)
    opts = json.loads(opts_json)
    kind = detect_kind()
    if kind in ("office-plain", "unknown"):
        return json.dumps({"found": False, "tried": 0, "elapsed": 0,
                           "message": "الملف مش مشفّر أو الصيغة غير مدعومة.", "kind": kind}, ensure_ascii=False)
    cands = build_candidates(words, opts)
    start = time.time()
    last = start
    tried = 0
    reader = None

    if kind == "pdf":
        try:
            reader = PdfReader(PATH)
            if not reader.is_encrypted:
                return json.dumps({"found": False, "tried": 0, "elapsed": 0, "message": "الملف مش مشفّر أصلًا.", "kind": kind})
        except Exception as e:
            return json.dumps({"found": False, "tried": 0, "elapsed": 0, "message": "ما افتحش PDF", "kind": kind})

    report({"message": "جاري تجربة " + str(len(cands)) + " كلمة...", "tried": 0, "total": len(cands)})

    for i, cand in enumerate(cands):
        tried = i + 1
        if wantStop():
            return json.dumps({"found": False, "tried": tried, "elapsed": int(time.time()-start),
                               "message": "تم الإيقاف.", "kind": kind}, ensure_ascii=False)
        if i % 60 == 0:
            await asyncio.sleep(0)
        try:
            ok = check_pdf(reader, cand) if kind == "pdf" else check_office(cand, kind)
        except Exception:
            ok = False

        now = time.time()
        if ok:
            b64 = ""
            try:
                b64 = base64.b64encode(decrypt_file(kind, cand)).decode("ascii")
            except Exception:
                b64 = ""
            return json.dumps({"found": True, "password": cand, "tried": tried,
                               "elapsed": int(now-start), "kind": kind, "decryptedBase64": b64}, ensure_ascii=False)

        if now - last >= 0.35 or i % 25 == 0:
            report({"tried": tried, "total": len(cands),
                    "rate": int(tried / max(0.001, now-start)),
                    "elapsed": int(now-start),
                    "line": ("tried " + str(tried) + ": " + cand) if i % 100 == 0 else None})
            last = now

    return json.dumps({"found": False, "tried": tried, "elapsed": int(time.time()-start),
                       "message": "خلصت المحاولات وما اتلقتش كلمة سر. جرّب كلمات إضافية أو فعّل السنين.", "kind": kind}, ensure_ascii=False)