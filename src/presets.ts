// Preset prompt corpus for tracing. Each preset stores its turns, not a rendered
// string: llama-moe-trace tokenises the prompt as-is and applies no chat template,
// so the wrapper is chosen at render time to match the model being traced.

export interface Preset {
  topic: string;
  title: string;
  text: Conversation;
}

interface Turn {
  role: "HUMAN" | "ASSISTANT";
  text?: string; // omitted on the final assistant turn: leaves generation open
}

export interface Conversation {
  turns: Turn[];
}

export function chatTurns(turns: Turn[]): Conversation {
  return { turns };
}

export function chat(user: string): Conversation {
  return chatTurns([{ role: "HUMAN", text: user }, { role: "ASSISTANT" }]);
}

export const CHAT_FORMATS = ["Test <role>", "LFM2.5 ChatML", "ChatML", "DeepSeek V4.1"] as const;
export type ChatFormat = (typeof CHAT_FORMATS)[number];

export interface CustomChatFormat {
  name: string;
  template: string;
}

const CUSTOM_SYSTEM = "You are a helpful assistant.";

function block(template: string, tag: string): string | null {
  // A block ends at its closing tag, the next block, or the end of the template —
  // so a bare [PREFIX] works without having to close it.
  const m = new RegExp(`\\[${tag}\\]([\\s\\S]*?)(?=\\[(?:/${tag}|PREFIX|SYSTEM|USER|ASSISTANT|GEN)\\]|$)`).exec(template);
  if (!m) return null;
  return m[1].replace(new RegExp(`\\[/${tag}\\]\\s*$`), "");
}

// A custom template is made of blocks: [PREFIX], [SYSTEM], [USER], [ASSISTANT], [GEN].
// {text} inside USER/ASSISTANT/SYSTEM is replaced with the message text; the
// final open assistant turn renders [GEN], where generation should start.
function renderCustom(c: Conversation, template: string): string {
  const sub = (s: string | null, text: string) => (s ?? "").replace(/\{text\}/g, text);
  let out = sub(block(template, "PREFIX"), "");
  out += sub(block(template, "SYSTEM"), CUSTOM_SYSTEM);
  for (const t of c.turns) {
    if (t.role === "HUMAN") out += sub(block(template, "USER"), t.text ?? "");
    else if (t.text === undefined) out += sub(block(template, "GEN"), "");
    else out += sub(block(template, "ASSISTANT"), t.text);
  }
  return out;
}

function renderRole(c: Conversation): string {
  let s = "<role>SYSTEM</role>detailed thinking on<|role_end|>";
  for (const t of c.turns) {
    if (t.role === "HUMAN") s += `<role>HUMAN</role>${t.text}<|role_end|>`;
    else if (t.text === undefined) s += "<role>ASSISTANT</role>\n";
    else s += `<role>ASSISTANT</role>\n${t.text}<|role_end|>`;
  }
  return s;
}

function renderChatML(c: Conversation, lfm25: boolean): string {
  // llama.cpp adds the model's BOS token when tokenising, so do not emit <|startoftext|>.
  let s = "<|im_start|>system\n" +
    (lfm25 ? "You are a helpful assistant trained by Liquid AI." : "You are a helpful assistant.") +
    "<|im_end|>\n";
  for (const t of c.turns) {
    if (t.role === "HUMAN") s += `<|im_start|>user\n${t.text}<|im_end|>\n`;
    else if (t.text === undefined) s += `<|im_start|>assistant\n${lfm25 ? "<think>\n" : ""}`;
    else s += `<|im_start|>assistant\n${t.text}<|im_end|>\n`;
  }
  return s;
}

// DeepSeek-V4.1-Flash-1017 encoding (deepseek-ai/encoding/encoding.py), text-only,
// thinking mode, default effort "high" = 75. llama.cpp adds the BOS token, so
// <｜begin▁of▁sentence｜> is not emitted. Prior assistant turns are rendered
// without their reasoning (drop_thinking), as the reference encoder does.
const DS_SYS = "<｜System｜>";
const DS_USER = "<｜User｜>";
const DS_ASSISTANT = "<｜Assistant｜>";
const DS_EOS = "<｜end▁of▁sentence｜>";
const DS_EFFORT = "Reasoning Effort: 75 (range 1-100, the higher the value, the more thorough the reasoning)\n\n";

function renderDeepSeekV41(c: Conversation): string {
  let s = DS_SYS + DS_EFFORT + CUSTOM_SYSTEM;
  for (const t of c.turns) {
    if (t.role === "HUMAN") s += DS_USER + t.text;
    else if (t.text === undefined) s += DS_ASSISTANT + "<think>\n";
    else s += DS_ASSISTANT + "</think>" + t.text + DS_EOS;
  }
  return s;
}

// The same wrapper expressed as a custom-format template (Settings).
export const DEEPSEEK_V41_TEMPLATE =
  `[SYSTEM]${DS_SYS}${DS_EFFORT}{text}[/SYSTEM]` +
  `[USER]${DS_USER}{text}[/USER]` +
  `[ASSISTANT]${DS_ASSISTANT}</think>{text}${DS_EOS}[/ASSISTANT]` +
  `[GEN]${DS_ASSISTANT}<think>\n[/GEN]`;

export function renderConversation(c: Conversation, format: string, customFormats: CustomChatFormat[] = []): string {
  const custom = customFormats.find((f) => f.name === format);
  if (custom) return renderCustom(c, custom.template);
  if (format === "DeepSeek V4.1") return renderDeepSeekV41(c);
  if (format === "LFM2.5 ChatML" || format === "ChatML") return renderChatML(c, format === "LFM2.5 ChatML");
  return renderRole(c);
}

export function presetText(p: Preset, format: string, customFormats: CustomChatFormat[] = []): string {
  return renderConversation(p.text, format, customFormats);
}

export const PRESET_TOPICS = [
  "Casual", "Teaching", "Math & logic", "Code", "Creative",
  "Structured", "Language", "Science", "History & geography",
  "Lifestyle", "Business", "Analysis",
];

export const PRESETS: Preset[] = [
  // ---- Casual
  { topic: "Casual", title: "Boring Sunday", text: chat("No plans, no budget, a whole boring Sunday ahead. What would you actually do?") },
  { topic: "Casual", title: "Cancel dinner politely", text: chat("Write a short, warm message to a neighbour: they invited me to dinner tonight but work ran over and I have to cancel.") },
  { topic: "Casual", title: "Remembering names", text: chat("I always forget people's names five seconds after hearing them. Give me a method that actually works.") },
  { topic: "Casual", title: "Tea or coffee for life", text: chat("I have to pick one: tea or coffee, for the rest of my life. Pick one and argue for it honestly.") },
  { topic: "Casual", title: "Multi-turn: bookshelf scheme", text: chatTurns([
    { role: "HUMAN", text: "My bookshelf is sorted alphabetically by author and it has become useless. What are better schemes?" },
    { role: "ASSISTANT", text: "Three common ones: by genre then author, by when you last read it, or by book height so tall books share a shelf. Which sounds useful to you?" },
    { role: "HUMAN", text: "The genre idea, but I have forty unfiled books. How do I start without reading all of them?" },
    { role: "ASSISTANT" },
  ]) },

  // ---- Teaching
  { topic: "Teaching", title: "Deleted file on SSD", text: chat("Explain what actually happens to a file when you delete it on a modern SSD, from the filesystem entry down to garbage collection.") },
  { topic: "Teaching", title: "Bike stays upright", text: chat("Why does a bike stay upright once it is moving, and why is the real explanation more subtle than the usual gyroscopic answer?") },
  { topic: "Teaching", title: "DNS step by step", text: chat("Walk me through DNS from the moment I type a domain to the IP arriving, step by step, assuming I know what a socket is.") },
  { topic: "Teaching", title: "Entropy three ways", text: chat("What is entropy, really? Explain it three ways: thermodynamics, information theory, and statistical counting, then say where the analogies break.") },
  { topic: "Teaching", title: "Process vs thread", text: chat("Explain the difference between a process and a thread, and give a concrete example where the choice genuinely matters.") },
  { topic: "Teaching", title: "ELI5: why sleep", text: chat("Explain to a seven-year-old why we need to sleep, without saying 'because your body says so'.") },

  // ---- Math & logic
  { topic: "Math & logic", title: "Chickens and rabbits", text: chat("A farmer counts 40 heads and 100 legs among chickens and rabbits. How many of each? Set up the equations and solve them.") },
  { topic: "Math & logic", title: "First 20 odd numbers", text: chat("What is the sum of the first 20 odd numbers? Compute it, then explain why the pattern comes out so neat.") },
  { topic: "Math & logic", title: "Sqrt(2) irrational", text: chat("Prove that the square root of 2 is irrational, in the classic contradiction style, one step per line.") },
  { topic: "Math & logic", title: "Switches and bulb", text: chat("Three switches outside a closed room control one bulb inside. You may enter the room once. Solve the puzzle and explain the trick that makes it work.") },
  { topic: "Math & logic", title: "Compound interest", text: chat("I invest 2000 at 7 percent yearly for 12 years, then stop contributing. How much is there at the end, and how much of that is growth on growth? Show the arithmetic.") },

  // ---- Code
  { topic: "Code", title: "Python JSONL reader", text: chat("Write a Python function that reads a JSONL file and yields each record whose 'ts' field parses as a valid ISO-8601 timestamp, skipping bad lines with a warning to stderr.") },
  { topic: "Code", title: "C++ pivot index", text: chat("Write a C++17 function that takes a span of ints and returns the index where the prefix sum is largest, handling empty input.") },
  { topic: "Code", title: "Rust merge sorted", text: chat("Write a Rust function that merges two sorted Vec<i32> into one sorted Vec using iterators, without cloning elements.") },
  { topic: "Code", title: "JS debounce", text: chat("Write a JavaScript debounce utility that also supports a leading option, and list three edge cases it should handle.") },
  { topic: "Code", title: "SQL top customers", text: chat("Tables: orders(id, customer_id, total, created_at). Write SQL for the three customers with the most orders in the last 90 days, and explain how you would break ties.") },
  { topic: "Code", title: "IPv4 regex", text: chat("Write a regular expression that matches a valid IPv4 address and nothing else, and explain each part of it.") },
  { topic: "Code", title: "Load-only deadlock", text: chat("My service deadlocks only under load, never in testing. List the likely causes in order of probability, and how to check each one.") },

  // ---- Creative
  { topic: "Creative", title: "Lighthouse letter", text: chat("Write a short story, around 300 words, that begins with a lighthouse keeper receiving a letter postmarked tomorrow.") },
  { topic: "Creative", title: "Haiku: static electricity", text: chat("Write a haiku about static electricity.") },
  { topic: "Creative", title: "Voice of a printer", text: chat("Write a short poem in the voice of an office printer that has been asked to print in colour one time too many.") },
  { topic: "Creative", title: "Five tones, one sentence", text: chat("Rewrite the sentence 'The meeting was cancelled.' five times, each in a clearly different tone, and name the tone.") },
  { topic: "Creative", title: "Invent a word", text: chat("Invent a word for the relief of discovering a plan you made turns out to be unnecessary. Give it a plausible etymology and use it in a sentence.") },

  // ---- Structured
  { topic: "Structured", title: "Planets as JSON", text: chat("Output a JSON array of five planets, each with fields name, moons, day_length_hours. No prose before or after.") },
  { topic: "Structured", title: "HTTP versions table", text: chat("Give me a markdown table comparing HTTP/1.1, HTTP/2 and HTTP/3 on latency, multiplexing and head-of-line blocking, plus one notes column.") },
  { topic: "Structured", title: "Used-car checklist", text: chat("Ten bullet points on what to check before buying a used car. No bullet longer than twelve words.") },
  { topic: "Structured", title: "Summarise a paragraph", text: chat(
    "Summarise this in exactly three sentences:\n" +
    "The town built its water tower in 1952 on the hill east of the river, which doubled the pressure " +
    "in the houses along the low street but left the villas on the ridge dependent on a pump that ran " +
    "only at night. Engineers argued for years about whether the pump was a temporary measure; it ran " +
    "until 2019, when a survey found the tower had been built on clay that shifts each winter by a " +
    "few centimetres, and the whole supply was rerouted through the old pump line instead.")
  },

  // ---- Language
  { topic: "Language", title: "Four-language weather", text: chat("Translate 'The weather is nice, but the wind is cold' into German, French, Spanish and Japanese, with romanisation for the Japanese.") },
  { topic: "Language", title: "Answer in Portuguese", text: chat("Answer entirely in Portuguese: what should a first-time visitor see in Lisbon in two days?") },
  { topic: "Language", title: "Fix the grammar", text: chat("Correct this sentence and explain each mistake: 'Me and him went to the shop which we was told about last week.'") },

  // ---- Science
  { topic: "Science", title: "Why the sky is blue", text: chat("Why is the sky blue, and why does the answer change once you account for violet light and how the eye responds to it?") },
  { topic: "Science", title: "CRISPR targeting", text: chat("Explain how CRISPR-Cas9 finds its target sequence, and what typically goes wrong in off-target cuts.") },
  { topic: "Science", title: "Inside a charging cell", text: chat("What actually happens inside a lithium-ion cell while it charges, ion by ion and phase by phase?") },
  { topic: "Science", title: "Weighing a dark galaxy", text: chat("How do astronomers estimate the mass of a galaxy that gives off very little light? Walk through the methods and their weaknesses.") },
  { topic: "Science", title: "Hot water freezing", text: chat("Does hot water ever freeze faster than cold water? Explain the cases where the claim is real and where it is just bad experiment design.") },

  // ---- History & geography
  { topic: "History & geography", title: "Rome, five causes", text: chat("Give five causes of the fall of the Western Roman Empire, ranked by how much historians actually agree on each.") },
  { topic: "History & geography", title: "Rivers as borders", text: chat("Why do so many world borders follow rivers, and where does that cause problems today?") },
  { topic: "History & geography", title: "Russian rivers and trade", text: chat("Explain how Russia's river systems and ports shaped its trade routes, and why so many routes run north-south when the country looks east-west.") },

  // ---- Lifestyle
  { topic: "Lifestyle", title: "Pantry pasta", text: chat("Give me a weeknight pasta recipe using only pantry staples, under twenty minutes, explaining the technique, not just the steps.") },
  { topic: "Lifestyle", title: "Four-week run plan", text: chat("Design a four-week beginner running plan for someone who can currently run five minutes, with rest days and a clear rule for when to advance.") },
  { topic: "Lifestyle", title: "Three days in Istanbul", text: chat("Plan three days in Istanbul with one museum, one food focus, and no more than two long walks total.") },

  // ---- Business
  { topic: "Business", title: "Push back on deadline", text: chat("Write a polite email pushing back on a deadline that is not feasible, offering a realistic alternative without over-apologising.") },
  { topic: "Business", title: "Rewrite-meeting agenda", text: chat("Draft three agenda items with timeboxes for a 45-minute meeting whose only decision is whether to rewrite a service or keep patching it.") },
  { topic: "Business", title: "Incident for stakeholders", text: chat("How do I explain a production incident to non-technical stakeholders without blaming anyone and without hiding what happened?") },

  // ---- Analysis
  { topic: "Analysis", title: "City vs small town", text: chat("Compare living in a big city with living in a small town: honest pros and cons on both sides, no fluff, no conclusion pushed at me.") },
  { topic: "Analysis", title: "EV vs hybrid, ten years", text: chat("Which is cheaper over ten years, an EV or a hybrid? Name every assumption that drives the answer before giving it.") },
];
