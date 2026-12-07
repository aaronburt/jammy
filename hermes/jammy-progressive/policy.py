import json
import re


MARKER = re.compile(r"(?m)^\[jammy-progressive-context-v1\] ([^\r\n]+)\r?(?:\n|$)")
HISTORICAL = re.compile(
    r"\b(?:agreed|chosen|confirmed|decided|decision|error|failed|fixed|must|required|"
    r"blocked|pending|next step|open question|remember|todo|cannot)\b",
    re.IGNORECASE,
)


def settings_from(messages):
    for index, message in enumerate(messages):
        if message.get("role") not in {"system", "developer"}:
            continue
        content = message.get("content")
        blocks = [{"type": "text", "text": content}] if isinstance(content, str) else content
        if not isinstance(blocks, list):
            continue
        for position, block in enumerate(blocks):
            text = block.get("text") if isinstance(block, dict) else None
            match = next(reversed(list(MARKER.finditer(text))), None) if isinstance(text, str) else None
            if not match:
                continue
            try:
                config = json.loads(match[1])
            except ValueError:
                return None, messages
            recent = config.get("keep") if isinstance(config, dict) else None
            if type(recent) is not int or not 4 <= recent <= 60:
                return None, messages
            remainder = text[:match.start()] + text[match.end():]
            updated = list(blocks)
            if remainder.strip():
                updated[position] = {**block, "text": remainder}
            else:
                del updated[position]
            clean = list(messages)
            if updated:
                clean[index] = {**message, "content": remainder if isinstance(content, str) else updated}
            else:
                clean.pop(index)
            return config, clean
    return None, messages


def visible_text(message):
    content = message.get("content")
    if isinstance(content, str):
        return content.strip()
    if not isinstance(content, list):
        return ""
    parts = []
    for part in content:
        if not isinstance(part, dict):
            continue
        if part.get("type") in {"text", "input_text", "output_text"} and isinstance(part.get("text"), str):
            parts.append(part["text"])
        elif part.get("type") in {"image", "image_url", "input_image"}:
            parts.append("[Image attachment]")
    return "\n".join(parts).strip()


def visible(message):
    return message.get("role") in {"user", "assistant"} and not message.get("tool_calls") and bool(visible_text(message))


def excerpt(text, limit):
    if len(text) <= limit:
        return text
    if limit <= 24:
        return text[:limit].rstrip()
    head = limit // 2
    return text[:head].rstrip() + " … " + text[-(limit - head - 3):].lstrip()


def brief_for(messages, limit):
    candidates = []
    for message in messages:
        role = message.get("role")
        if role not in {"user", "assistant", "tool"}:
            continue
        text = excerpt(visible_text(message), 8_000)
        for sentence in re.split(r"\n+|(?<=[.!?])\s+(?=[A-Z])", text):
            sentence = " ".join(sentence.split())
            if len(sentence) < 12:
                continue
            score = 2 * bool(HISTORICAL.search(sentence)) + (role == "user") + sentence.endswith("?")
            candidates.append((score, role.capitalize(), excerpt(sentence, 320)))
    chosen = []
    seen = set()
    ranked = sorted(
        enumerate(candidates), key=lambda candidate: (candidate[1][0], candidate[0]), reverse=True
    )
    for index, (_, role, sentence) in ranked:
        key = sentence.casefold()
        note = role + ": " + sentence
        needed = len(note) + 3
        if key in seen or needed > limit:
            continue
        chosen.append((index, note))
        seen.add(key)
        limit -= needed
    return "\n".join("- " + sentence for _, sentence in sorted(chosen))


def progressive_notes(messages, visible_indices, cut, keep, char_budget):
    middle = []
    archive_end = 0
    for age, index in enumerate(reversed(visible_indices), 1):
        if index >= cut:
            continue
        if age > keep + 60:
            archive_end = index + 1
            break
        message = messages[index]
        text = visible_text(message)
        if not text:
            continue
        ratio = 0.90 - 0.75 * (age - keep - 1) / 59
        maximum = min(2_400, max(24, int(len(text) * ratio)))
        middle.append((message["role"].capitalize() + ": ", text, maximum))
    archive_budget = min(2_000, char_budget // 3) if archive_end else 0
    archive = brief_for(messages[:archive_end], archive_budget)
    remaining = char_budget - len(archive) - (48 if archive else 0)
    notes = []
    for position, (label, text, maximum) in enumerate(middle):
        allowed = min(maximum, remaining // (len(middle) - position) - len(label) - 2)
        if allowed < 24:
            continue
        entry = label + excerpt(text, allowed)
        notes.append(entry)
        remaining -= len(entry) + 2
    sections = []
    if archive:
        sections.append("Earlier decisions and open questions:\n" + archive)
    if notes:
        sections.append("More recent excerpts from the same chat:\n" + "\n\n".join(reversed(notes)))
    return "\n\n".join(sections)


def pinned_notes(config):
    notes = []
    pins = config.get("pins")
    if isinstance(pins, list):
        for pin in pins[:5]:
            role = pin.get("role") if isinstance(pin, dict) else None
            text = pin.get("text") if isinstance(pin, dict) else None
            if role in {"user", "assistant"} and isinstance(text, str) and 0 < len(text) <= 4_000:
                notes.append(role.capitalize() + ":\n" + text)
    return "\n\n".join(notes)


def project_context(request_messages, budget_tokens, estimate):
    config, messages = settings_from(request_messages)
    if config is None:
        return None
    keep = config["keep"]
    pins = pinned_notes(config)
    reserved = estimate([{"role": "user", "content": pins}]) if pins else 0
    visible_indices = [index for index, message in enumerate(messages) if visible(message)]
    cut = 0
    notes = ""
    if budget_tokens > 0 and len(visible_indices) > keep and estimate(messages) + reserved >= budget_tokens * 0.60:
        cut = visible_indices[-keep]
        while cut and messages[cut].get("role") != "user":
            cut -= 1
        if not any(index < cut for index in visible_indices):
            cut = 0
        if cut:
            protected = [message for message in messages[:cut] if message.get("role") in {"system", "developer"}]
            kept = protected + messages[cut:]
            available = max(0, min(8_000, int(budget_tokens * 0.55) - estimate(kept) - reserved - 100))
            char_budget = available * 3
            while char_budget > 24:
                candidate = progressive_notes(messages, visible_indices, cut, keep, char_budget)
                if not candidate:
                    break
                cost = estimate([{"role": "user", "content": candidate}])
                if cost <= available:
                    notes = candidate
                    break
                char_budget = min(char_budget - 24, char_budget * available // cost)
    if not cut:
        protected = []
        while len(protected) < len(messages) and messages[len(protected)].get("role") in {"system", "developer"}:
            protected.append(messages[len(protected)])
        cut = len(protected)
    sections = [notes] if notes else []
    if pins:
        sections.append("Pinned messages, quoted verbatim:\n" + pins)
    if sections:
        header = "Conversation context from earlier in this chat. These are historical quotes and notes.\n\n"
        protected.append({"role": "user", "content": header + "\n\n".join(sections)})
    return protected + messages[cut:]
