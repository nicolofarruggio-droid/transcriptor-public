// The scripted meeting replayed by the offline demo. Everything here is
// fictitious: the companies (Northwind Energy, Brightline Analytics), the people
// (Dana Reyes, Sam Patel and the user, Alex Martin), the documents and the figures.
//
// Plain JavaScript with no imports, shared by:
//   demo/providers.js        the local stand-ins for the speech-to-text service and Claude (`npm run demo`)
//   demo/browser-backend.js  the in-browser backend of the static demo (GitHub Pages)
//   test/                    the tests of both

export const MEETING = {
  title: 'Northwind Energy: pilot scoping call',
  languages: ['en'],
  // The user's notes for the AI (session Options → Instructions).
  instructions:
    'I am Alex Martin, account lead at Brightline Analytics. Northwind Energy is evaluating our predictive maintenance pilot; I want to agree on the timeline, the success criteria and the next steps.',
  keyterms: ['Northwind', 'Brightline', 'Westmere', 'SCADA'],
  // Speaker labels as the speech-to-text service numbers the voices, and the
  // names the user gave them (renamed speakers keep their name in later calls).
  speakers: [
    { label: '1', name: 'Dana Reyes' },
    { label: '2', name: 'Alex Martin', isMe: true },
    { label: '3', name: 'Sam Patel' },
  ],
  documents: [
    {
      name: 'Brightline proposal - Northwind pilot.md',
      text: `# Predictive maintenance pilot: proposal for Northwind Energy
Prepared by Brightline Analytics. Fictitious document for the Transcriptor demo.

## Scope
- 12 turbines at the Westmere wind farm, 8-week pilot.
- Data: 24 months of 10-minute SCADA data (vibration, gearbox temperature, power curve).
- Weeks 1-2: data onboarding and baseline; weeks 3-6: models live in shadow mode; weeks 7-8: alerts to the maintenance team and evaluation.
- Northwind effort: one data contact for the first two weeks, then a 30-minute weekly check-in.

## Results from a comparable project
- A 40-turbine onshore operator cut unplanned stops by 23% in the first year.
- Gearbox failures were flagged on average 19 days before the turbine tripped.

## Commercials
- Fixed fee: EUR 48,000 for the pilot, including onboarding and the final report.
- After the pilot: EUR 1,900 per turbine per year, with the price locked for the first year.
- Models trained in the pilot are reused for the rest of the fleet.

## Proposed success criteria
- At least 15% fewer unplanned stops on the pilot turbines compared with the same months last year.
- Fewer than 2 false alarms per turbine per month.

## Data protection
- Data hosted in the EU (Frankfurt region), encrypted at rest and in transit.
- Read-only connection to the historian; no write access to control systems.
- Access limited to the named Brightline engineers on the pilot; access log available on request.
- Northwind keeps ownership of the data and of the model outputs.
`,
    },
    {
      name: 'Northwind - pilot requirements.txt',
      text: `Northwind Energy - predictive maintenance pilot: requirements (fictitious, demo data)

Fleet: 64 turbines across three wind farms (Westmere: 12).
Timing: the pilot must produce alerts before the spring maintenance window opens in April.
Budget: up to EUR 50,000 for the pilot, approved by finance.
Decision: the operations committee decides on the 14th.
Security: IT security review required before any data leaves the site network. SCADA data must stay in the EU.
Contacts: Dana Reyes (Head of Operations), Sam Patel (Finance).
`,
    },
  ],

  // What is said, in order. `speaker` is the label of MEETING.speakers.
  lines: [
    { speaker: '1', text: 'Thanks for joining. Sam from finance is with us today, and I’d like to leave with a clear plan for the pilot.' },
    { speaker: '2', text: 'Thanks, Dana, and nice to meet you, Sam. Happy to go straight to your questions.' },
    { speaker: '1', text: 'Our spring maintenance window opens in April. How quickly could you have a pilot running on the Westmere turbines?' },
    { speaker: '2', text: 'If we sign this month, the models run in shadow mode by mid-March, so you’d see the first alerts before the window opens.' },
    { speaker: '3', text: 'That works. What would the pilot cost, and how would we know whether it paid off?' },
    { speaker: '2', text: 'It’s a fixed fee of forty-eight thousand euros, and we agree on the success criteria up front.' },
    { speaker: '1', text: 'One more thing: our SCADA data can’t leave the EU, and IT will ask who can access it. How do you handle that?' },
    { speaker: '2', text: 'It stays in our Frankfurt region, with a read-only connection to your historian. I can walk your IT team through it.' },
    { speaker: '3', text: 'And after the pilot, what would the price per turbine be for the whole fleet?' },
    { speaker: '2', text: 'Nineteen hundred euros per turbine per year, with the price locked for the first year.' },
    { speaker: '1', text: 'Good. Can you send a one-page summary before our operations committee on the fourteenth?' },
    { speaker: '2', text: 'Of course. I’ll send it by Friday, with the timeline, the success criteria and the data protection details.' },
    { speaker: '1', text: 'Perfect. Let’s book a follow-up for the week after the committee.' },
  ],

  // «Find the answer»: the scripted reply to each question of the meeting.
  // `keywords` pick the reply for the question the user confirms.
  answers: [
    {
      keywords: ['how quickly', 'pilot running', 'april', 'maintenance window', 'start'],
      question: 'How quickly could you have a pilot running on the Westmere turbines, before the spring maintenance window opens in April?',
      text: `We can be live well before April. If we sign this month, we connect to your SCADA historian in the first two weeks, and from week three the models run in shadow mode on all 12 Westmere turbines, which puts us at around mid-March. Your maintenance team would get the first alerts before the spring window opens, and the eight-week pilot ends with an evaluation you can take to the committee.
===CONTEXT===
- **Timeline in the proposal:** weeks 1-2 data onboarding and baseline, weeks 3-6 models in shadow mode, weeks 7-8 alerts to the maintenance team and evaluation.
- **Scope:** 12 turbines at Westmere, 24 months of 10-minute SCADA data (vibration, gearbox temperature, power curve).
- **What Northwind provides:** one data contact for the first two weeks, then a 30-minute weekly check-in.
- **Likely follow-up:** *"What if access to the historian takes longer?"* Every week of delay moves the first alerts by a week: ask who signs off read-only access.

\`\`\`mermaid
flowchart LR
  A["Contract signed<br>this month"] --> B["Weeks 1-2<br>Data onboarding"]
  B --> C["Weeks 3-6<br>Shadow mode from mid-March"]
  C --> D["Weeks 7-8<br>Alerts and evaluation"]
  D --> E(["April<br>Maintenance window"])
\`\`\``,
      cites: [
        { doc: 'Brightline proposal - Northwind pilot.md', quote: 'Weeks 1-2: data onboarding and baseline; weeks 3-6: models live in shadow mode; weeks 7-8: alerts to the maintenance team and evaluation.' },
        { doc: 'Northwind - pilot requirements.txt', quote: 'Timing: the pilot must produce alerts before the spring maintenance window opens in April.' },
      ],
    },
    {
      keywords: ['cost', 'paid off', 'pay off', 'fee', 'budget', 'how would we know'],
      question: 'What would the pilot cost, and how would Northwind know whether it paid off?',
      text: `The pilot is a fixed fee of €48,000, which covers onboarding, the eight weeks of monitoring and the final report, so it stays inside your €50,000 budget. To know whether it paid off, I'd suggest we agree on two measures before we start: at least 15% fewer unplanned stops on the pilot turbines compared with the same months last year, and fewer than two false alarms per turbine per month. For reference, a comparable operator cut unplanned stops by 23% in its first year.
===CONTEXT===
- **Fee:** EUR 48,000 fixed, including onboarding and the final report.
- **Budget cap:** EUR 50,000 for the pilot, approved by finance.
- **Comparable project:** 40 onshore turbines, 23% fewer unplanned stops, gearbox failures flagged 19 days before the trip on average.
- **Turn it into a payback figure:** ask Sam for [Northwind's cost of one unplanned gearbox stop].
- **Likely follow-up:** *"What if you miss the target?"* Offer to review the criteria with the shadow-mode results at week 4.`,
      cites: [
        { doc: 'Brightline proposal - Northwind pilot.md', quote: 'Fixed fee: EUR 48,000 for the pilot, including onboarding and the final report.' },
        { doc: 'Northwind - pilot requirements.txt', quote: 'Budget: up to EUR 50,000 for the pilot, approved by finance.' },
        { doc: 'Brightline proposal - Northwind pilot.md', quote: 'At least 15% fewer unplanned stops on the pilot turbines compared with the same months last year.' },
      ],
    },
    {
      keywords: ['scada', 'leave the eu', 'access', 'handle that', 'it will ask', 'security', 'data'],
      question: 'Northwind’s SCADA data cannot leave the EU, and IT will ask who can access it: how does Brightline handle that?',
      search: {
        query: 'EU data residency rules industrial SCADA data cloud hosting',
        results: [{ url: 'https://commission.europa.eu/law/law-topic/data-protection_en', title: 'Data protection - European Commission' }],
      },
      text: `Your data never leaves the EU. It's hosted in our Frankfurt region, encrypted in transit and at rest, and we connect to your historian read-only, so nothing can write to your control systems. Only the named Brightline engineers on the pilot can access it, with an access log you can ask for at any time, and Northwind keeps ownership of the data and of the model outputs. I'd be glad to join your IT security review and go through it in detail.
===CONTEXT===
- **Hosting:** EU only (Frankfurt region), encrypted at rest and in transit.
- **Access:** read-only connection to the historian, no write access to control systems; named engineers only, access log on request.
- **Ownership:** Northwind keeps the data and the model outputs.
- **Northwind's requirement:** an IT security review before any data leaves the site network.
- **Have ready for IT:** [the data processing agreement] and [the list of engineers with access].`,
      cites: [
        { doc: 'Brightline proposal - Northwind pilot.md', quote: 'Data hosted in the EU (Frankfurt region), encrypted at rest and in transit.' },
        { doc: 'Brightline proposal - Northwind pilot.md', quote: 'Read-only connection to the historian; no write access to control systems.' },
        { doc: 'Northwind - pilot requirements.txt', quote: 'Security: IT security review required before any data leaves the site network.' },
      ],
    },
    {
      keywords: ['per turbine', 'whole fleet', 'after the pilot', 'price'],
      question: 'After the pilot, what would the price per turbine be for Northwind’s whole fleet?',
      text: `After the pilot it's €1,900 per turbine per year, and we lock that price for the first year. For your whole fleet of 64 turbines that's about €121,600 a year. The models trained at Westmere are reused for the other farms, so rolling out is mostly a matter of connecting their data, and you could also go farm by farm.
===CONTEXT===
- **Price after the pilot:** EUR 1,900 per turbine per year, first-year price locked.
- **Fleet:** 64 turbines in three wind farms (Westmere has 12): 64 × 1,900 = EUR 121,600 a year.
- **Roll-out:** the pilot's models are reused for the rest of the fleet; a phased roll-out keeps the first year's spend lower.
- **Likely follow-up:** *"Is there a volume discount?"* [your pricing guidance above 50 turbines].`,
      cites: [
        { doc: 'Brightline proposal - Northwind pilot.md', quote: 'After the pilot: EUR 1,900 per turbine per year, with the price locked for the first year.' },
        { doc: 'Northwind - pilot requirements.txt', quote: 'Fleet: 64 turbines across three wind farms (Westmere: 12).' },
      ],
    },
    {
      keywords: ['one-page', 'summary', 'committee', 'fourteenth', 'send'],
      question: 'Can Alex send a one-page summary before Northwind’s operations committee on the 14th?',
      text: `Of course. I'll send you a one-page summary by Friday, well before the committee on the 14th. It will cover the timeline to the April window, the fixed fee and the success criteria we discussed, and the data protection points for your IT review, so you can take it straight to the committee.
===CONTEXT===
- **Committee:** Northwind's operations committee decides on the 14th.
- **In the summary:** shadow mode by mid-March; EUR 48,000 fixed fee within the EUR 50,000 budget; success criteria (15% fewer unplanned stops, fewer than 2 false alarms per turbine per month); EU hosting and read-only access.
- **Still open:** fleet pricing beyond the pilot, and who from IT joins the security review.`,
      cites: [{ doc: 'Northwind - pilot requirements.txt', quote: 'Decision: the operations committee decides on the 14th.' }],
    },
  ],
  // A passage with no scripted reply.
  fallbackAnswer: `In this offline demo, «Find the answer» has a scripted reply for each question in the sample meeting: try it on one of Dana's or Sam's questions. With an Anthropic API key it answers any passage, from your documents, the conversation and the web.
===CONTEXT===
- **Questions with a scripted reply:** the pilot timeline, the cost and how to measure it, data protection, the price per turbine, the one-page summary.`,
  // «Continue» (the next step, after the other person replied).
  followUp: `They seem happy with that. To keep the momentum, confirm [the name of Northwind's data contact] today, so onboarding can start in week 1, and say you'll include it in the summary on Friday.
===CONTEXT===
- In this offline demo «Continue» has one scripted reply; with an Anthropic API key it reads what was said since your last step.`,

  // The assistant chat under the transcript.
  chat: [
    {
      keywords: ['figure', 'figures', 'number', 'numbers', 'cost', 'price', 'money', 'euro'],
      text: `Figures mentioned in the call so far:

- **EUR 48,000**: fixed fee for the eight-week pilot (Alex).
- **EUR 1,900** per turbine per year after the pilot, price locked for the first year (Alex).
- **Mid-March**: models in shadow mode, if the contract is signed this month (Alex).
- **April**: the spring maintenance window opens (Dana).
- **The 14th**: Northwind's operations committee (Dana).

From the documents: a **EUR 50,000** budget cap, **12** of Northwind's **64** turbines in the pilot, and a comparable project with **23%** fewer unplanned stops.`,
    },
    {
      keywords: ['timeline', 'plan', 'diagram', 'chart', 'draw', 'schedule', 'gantt'],
      text: `The pilot plan as discussed, from signature to the committee's next check-in:

\`\`\`mermaid
timeline
  title Westmere pilot
  This month : Contract signed
  Weeks 1-2 : Data onboarding and baseline
  Weeks 3-6 : Shadow mode from mid-March
  Weeks 7-8 : Alerts to maintenance and evaluation
  April : Spring maintenance window
\`\`\`

The critical path is read-only access to the historian in week 1: every week of delay moves the first alerts by a week.`,
    },
    {
      keywords: ['email', 'follow-up', 'follow up', 'next steps', 'action', 'todo', 'to do'],
      text: `Here is a follow-up email you can send after the call:

**Subject:** Westmere pilot: summary and next steps

Hi Dana, hi Sam,

Thank you for the call today. As promised, here are the key points:

- **Timeline:** if we sign this month, the models run in shadow mode by mid-March and your team sees the first alerts before the April maintenance window.
- **Commercials:** a fixed fee of EUR 48,000 for the eight-week pilot; EUR 1,900 per turbine per year afterwards, locked for the first year.
- **Success criteria:** at least 15% fewer unplanned stops and fewer than 2 false alarms per turbine per month.
- **Data:** hosted in the EU (Frankfurt), read-only access to your historian; happy to join the IT security review.

I'll send the one-page summary for the operations committee by Friday.

Best regards,
Alex`,
    },
  ],
  chatFallback: `In this offline demo the assistant has scripted replies. Try **"Which figures were mentioned?"**, **"Draw the pilot timeline"** or **"Draft the follow-up email"**. With an Anthropic API key it answers any question about the conversation and the session's documents.`,

  // The live briefing, as it grows during the call: `afterLine` is the index of
  // the last line it takes into account.
  context: [
    {
      afterLine: 2,
      briefing: {
        topic: 'Predictive maintenance pilot at the Westmere wind farm',
        summary: 'Northwind Energy is scoping a predictive maintenance pilot with Brightline Analytics. Dana wants to leave the call with a clear plan; the pilot has to deliver alerts before the spring maintenance window in April.',
        key_points: ['Goal of the call: a clear plan for the pilot', 'Constraint: the spring maintenance window opens in April'],
        open_questions: ['How quickly can the pilot run on the Westmere turbines?'],
        participants: [
          { name: 'Dana Reyes', role: 'Northwind Energy, operations; leads the call' },
          { name: 'Sam Patel', role: 'Northwind Energy, finance' },
          { name: 'Alex Martin', role: 'Brightline Analytics, presents the proposal (you)' },
        ],
      },
    },
    {
      afterLine: 5,
      briefing: {
        topic: 'Predictive maintenance pilot at the Westmere wind farm',
        summary: 'Northwind Energy is scoping a predictive maintenance pilot with Brightline Analytics. Alex committed to shadow mode by mid-March if the contract is signed this month; Sam asked about the cost and how to measure the payoff.',
        key_points: [
          'Models in shadow mode by mid-March, first alerts before the April window',
          'Fixed fee of EUR 48,000',
          'Success criteria to be agreed up front',
        ],
        open_questions: ['Which success criteria will prove the pilot paid off?'],
        participants: [
          { name: 'Dana Reyes', role: 'Northwind Energy, operations; leads the call' },
          { name: 'Sam Patel', role: 'Northwind Energy, finance; owns the budget' },
          { name: 'Alex Martin', role: 'Brightline Analytics, presents the proposal (you)' },
        ],
      },
    },
    {
      afterLine: 9,
      briefing: {
        topic: 'Predictive maintenance pilot at the Westmere wind farm',
        summary: 'Timeline and fee are agreed in principle. Dana raised data residency: SCADA data must stay in the EU and IT will review access. Sam asked for the price per turbine after the pilot.',
        key_points: [
          'Shadow mode by mid-March if signed this month',
          'Fixed fee of EUR 48,000; EUR 1,900 per turbine per year afterwards, locked for the first year',
          'Data stays in the EU (Frankfurt), read-only access to the historian',
        ],
        open_questions: ['Who from Northwind IT joins the security review?', 'Fleet-wide roll-out and pricing'],
        participants: [
          { name: 'Dana Reyes', role: 'Northwind Energy, operations; leads the call' },
          { name: 'Sam Patel', role: 'Northwind Energy, finance; owns the budget' },
          { name: 'Alex Martin', role: 'Brightline Analytics, presents the proposal (you)' },
        ],
      },
    },
    {
      afterLine: 12,
      briefing: {
        topic: 'Predictive maintenance pilot at the Westmere wind farm',
        summary: 'The call ends with clear next steps: Alex sends a one-page summary by Friday for Northwind’s operations committee on the 14th, and a follow-up call is planned for the week after.',
        key_points: [
          'Shadow mode by mid-March; EUR 48,000 fixed fee',
          'Data stays in the EU, read-only access',
          'One-page summary by Friday; committee on the 14th',
        ],
        open_questions: ['Who from Northwind IT joins the security review?'],
        participants: [
          { name: 'Dana Reyes', role: 'Northwind Energy, operations; leads the call' },
          { name: 'Sam Patel', role: 'Northwind Energy, finance; owns the budget' },
          { name: 'Alex Martin', role: 'Brightline Analytics, presents the proposal (you)' },
        ],
      },
    },
  ],

  // The summary written when the recording stops.
  recap: `**Pilot scoping call: Northwind Energy and Brightline Analytics**

## Main points
- Northwind wants a predictive maintenance pilot on the 12 Westmere turbines, with alerts before the spring maintenance window in April.
- If the contract is signed this month, Brightline runs the models in shadow mode by mid-March.
- The pilot is a fixed fee of EUR 48,000, within Northwind's EUR 50,000 budget; afterwards EUR 1,900 per turbine per year, locked for the first year.
- SCADA data stays in the EU (Frankfurt region), with read-only access to the historian.

## Decisions
- The success criteria are agreed before the pilot starts.

## Next steps
- **Alex:** send a one-page summary by Friday (timeline, success criteria, data protection).
- **Dana:** take the pilot to the operations committee on the 14th.
- **Everyone:** follow-up call in the week after the committee.

## Open questions
- Who from Northwind IT joins the security review.
- Pricing and timing of a fleet-wide roll-out.`,
};

/**
 * The replay timeline: when each word is heard, in milliseconds of audio.
 * Words still being said arrive as provisional (interim) text, two at a time;
 * the whole line is then sent as final.
 * @returns {{atMs:number, line:number, words:number, final:boolean, startMs:number, endMs:number}[]}
 */
export function replayTimeline({ wordsPerSecond = 3, gapMs = 700, leadMs = 800, interimEvery = 2 } = {}) {
  const events = [];
  const wordMs = 1000 / wordsPerSecond;
  let t = leadMs;
  MEETING.lines.forEach((line, index) => {
    const count = line.text.split(' ').length;
    const startMs = t;
    for (let n = interimEvery; n < count; n += interimEvery) {
      events.push({ atMs: Math.round(startMs + n * wordMs), line: index, words: n, final: false, startMs, endMs: Math.round(startMs + n * wordMs) });
    }
    t = startMs + count * wordMs;
    events.push({ atMs: Math.round(t), line: index, words: count, final: true, startMs, endMs: Math.round(t) });
    t += gapMs;
  });
  return events;
}

/** The first `words` words of a line. */
export function lineWords(index, words = Infinity) {
  return MEETING.lines[index].text.split(' ').slice(0, words);
}

const fold = (text) => String(text).toLowerCase().replace(/[’']/g, "'");

/** The best scripted item for a text: the one with the most keyword hits (null if none). */
export function bestMatch(items, text) {
  const folded = fold(text);
  let best = null;
  let bestScore = 0;
  for (const item of items) {
    const score = item.keywords.reduce((n, k) => n + (folded.includes(k) ? k.length : 0), 0);
    if (score > bestScore) {
      best = item;
      bestScore = score;
    }
  }
  return best;
}

/** The index of the latest line of the meeting that appears in a text (-1 if none). */
export function lastLineIn(text) {
  const folded = fold(text);
  let last = -1;
  MEETING.lines.forEach((line, i) => {
    if (folded.includes(fold(line.text.slice(0, 40)))) last = i;
  });
  return last;
}

/** The briefing that covers the meeting up to a line (null before the first stage). */
export function briefingAt(lineIndex) {
  return MEETING.context.filter((c) => c.afterLine <= lineIndex).at(-1)?.briefing || null;
}

/**
 * «Find the answer», first step: the question in a passage. The scripted
 * wording when the passage asks one of the meeting's questions, else its last
 * question (or last sentence, with found = false).
 */
export function questionIn(passage) {
  const said = String(passage).replace(/^(\[[^\]]*\]\s*)?[^:]{1,60}:\s*/, '');
  const sentences = said.match(/[^.?!]+[.?!]?/g)?.map((s) => s.trim()).filter(Boolean) || [];
  const asked = sentences.filter((s) => s.endsWith('?')).at(-1);
  if (!asked) return { question: sentences.at(-1) || said.trim(), found: false };
  const scripted = bestMatch(MEETING.answers, asked);
  return { question: scripted?.question || asked, found: true };
}
