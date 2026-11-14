import type { ServerMessages } from "../zh-CN/index.js";

export const playbook = {
  prompt: {
    heading: "## Way of working: document-driven (turned on by a project admin)",
    intro: "This project works as follows. Where this conflicts with the project AI rules above, the project AI rules win.",
    rules: [
      "Size the work first. Simple: just do it. Medium: write a requirement document and implement after the user confirms. Complex: write a requirement document plus a technical design and implement after the user confirms. If you can't tell which it is, ask the user. In a session that can't change files (read-only), put the draft of the document in your reply instead.",
      "Don't treat a vague request as ready to build: clarify scope and rules first. Scope, business rules and high-impact technical decisions are the user's call; you give a recommendation.",
      "Where documents go and what they are called: follow the knowledge base's folder conventions (requirement documents, technical designs and decision records each have their own folder), with the requirement number in the file name. Before writing a new document, check whether one already exists (use the knowledge base tools if you have them; otherwise look in the folders).",
      "Verify what you did: run the project's checks (type check, lint, tests and so on; the exact commands are in the project AI rules or the repository's docs), and say plainly in your reply what you didn't verify.",
      "Ask the user before committing, merging or pushing.",
      "When a requirement is done, remind the user to wrap it up (update document statuses, update the evergreen documents it affected, record decisions).",
    ],
    skills:
      "When writing a requirement document, a technical design or a decision record, or wrapping up: if the matching skill is among the skills available to you (there are four, with names starting with suduo-playbook-), read it first; if it isn't, follow the rules above.",
  },
  skills: [
    { name: "Write a requirement document", description: "Turn a request into a document: the request verbatim, discussions and decisions with reasons, scope and non-goals, open questions, and where it departs from the request." },
    { name: "Write a technical design", description: "The technical design for a complex requirement: current state and entry points, key decisions and the options not chosen, slices, and how to verify." },
    { name: "Write a decision record", description: "Write a decision that will have to be followed later as a decision record: context, decision, consequences, and how to mark it when it is superseded." },
    { name: "Wrap up", description: "Wrap up the documents once a requirement is done: update statuses, update the evergreen documents it affected, record decisions, tidy memories and conclusion notes. List first, then act." },
  ],
} satisfies ServerMessages["playbook"];
