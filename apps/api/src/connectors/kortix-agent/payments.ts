/**
 * `kortix_payments`: Kortix Agentic Payments, the payment cards a person gives
 * an agent, like sending a card to a coworker. A card is what the person
 * typed: number, expiry, CVC, cardholder, billing address, and a note in their
 * own words (what it is for, how much the agent may spend, whom to ask).
 * Kortix enforces nothing on it; the note is the instruction.
 *
 * One account is one wallet, like a Kortix Vault account (./vault.ts): a
 * person adds the account (private to them), adds the card, and shares the
 * account with the agents that may pay with it. Sharing decides who reaches
 * it; the workspace's tool rules (Allow / Ask / Block per agent) decide who
 * may change a card. The agent reads a card with `get_card`; the connector's
 * audit log records every read.
 *
 * WORK IN PROGRESS, and said so to the person who adds a card
 * ({@link WIP_NOTICE}, `acknowledge_risk`): the card is stored whole, CVC
 * included, encrypted with the workspace's key, and the agent sees it.
 *
 * Card details go back under `caller_only` (`CALLER_ONLY_KEY`), like the
 * Vault's secrets, and the argument names that carry them (`card_number`,
 * `cvc`) are redacted from approval previews and the audit log
 * (../args-preview.ts).
 */
import { randomBytes } from 'node:crypto';
import { CALLER_ONLY_KEY } from '../args-preview';
import { type AgentTool, b, DESTRUCTIVE, optStr, READ, s, schema, ToolInputError, WRITE } from './tool';

/** At most this many cards per wallet. */
export const CARDS_MAX = 20;
const NAME_MAX_CHARS = 200;
const NOTE_MAX_CHARS = 4000;

/** What the person who adds a card is told, and must accept with `acknowledge_risk: true`. */
export const WIP_NOTICE =
  'Kortix Agentic Payments is early work in progress. The card is stored as you enter it, CVC included, encrypted with ' +
  "this workspace's key; storing a CVC does not meet PCI DSS. The agent reads the whole card when it pays, and it can " +
  'appear in its session. Kortix enforces no limit: write what the agent may spend in the note. Use a card you can ' +
  'freeze, with a low limit, or a virtual card from your bank.';

export interface BillingAddress {
  line1: string;
  line2?: string | null;
  city: string;
  state?: string | null;
  postal_code: string;
  /** ISO 3166-1 alpha-2, e.g. "US". */
  country: string;
}

export interface PaymentCard {
  id: string;
  label: string;
  /** Digits only. */
  number: string;
  expMonth: number;
  /** Four digits. */
  expYear: number;
  cvc: string;
  /** The cardholder name as printed. */
  name: string;
  billing?: BillingAddress | null;
  email?: string | null;
  phone?: string | null;
  /** The person's instructions to the agent: what the card is for, how much it may spend. */
  note?: string | null;
  addedAt: string;
  updatedAt?: string;
}

/** One account is one wallet: its cards. */
export interface PaymentsData {
  cards?: PaymentCard[];
}

/** The wallet's cards. Pure. */
export const cardsOf = (data: PaymentsData): PaymentCard[] => data.cards ?? [];

const withCards = (data: PaymentsData, cards: PaymentCard[]): PaymentsData => ({ ...data, cards });

const newId = () => `card_${randomBytes(5).toString('hex')}`;
const callerOnly = (secrets: Record<string, unknown>) => ({ [CALLER_ONLY_KEY]: secrets });

function capped(value: string | null | undefined, name: string, max = NAME_MAX_CHARS): string | null {
  if (value && value.length > max) throw new ToolInputError(`${name} is longer than ${max} characters`);
  return value ?? null;
}

// ── Card details ─────────────────────────────────────────────────────────────

/** The Luhn checksum every card number carries (ISO/IEC 7812). Pure. */
export function luhnValid(digits: string): boolean {
  let sum = 0;
  for (let k = 0; k < digits.length; k++) {
    let d = Number(digits[digits.length - 1 - k]);
    if (k % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/** The card network a number belongs to, from its leading digits; "card" when unknown. Pure. */
export function cardBrand(digits: string): string {
  const two = Number(digits.slice(0, 2));
  const three = Number(digits.slice(0, 3));
  const four = Number(digits.slice(0, 4));
  if (digits.startsWith('4')) return 'visa';
  if ((two >= 51 && two <= 55) || (four >= 2221 && four <= 2720)) return 'mastercard';
  if (two === 34 || two === 37) return 'amex';
  if (digits.startsWith('6011') || digits.startsWith('65') || (three >= 644 && three <= 649)) return 'discover';
  if (four >= 3528 && four <= 3589) return 'jcb';
  if (two === 36 || two === 38 || two === 39 || (three >= 300 && three <= 305)) return 'diners';
  if (two === 62) return 'unionpay';
  return 'card';
}

/** A card number as stored: digits only, 12 to 19 of them, with a valid checksum. */
export function parseCardNumber(value: string): string {
  const digits = value.replace(/[\s-]/g, '');
  if (!/^\d{12,19}$/.test(digits)) throw new ToolInputError('card_number must be 12 to 19 digits (spaces and dashes are fine)');
  if (!luhnValid(digits)) throw new ToolInputError('card_number fails its checksum: check for a typo');
  return digits;
}

/** The last moment a card with this expiry works: the end of its month, UTC. */
const expiresAt = (month: number, year: number) => Date.UTC(year, month, 1) - 1;

function parseExpiry(monthValue: unknown, yearValue: unknown, now: number): { expMonth: number; expYear: number } {
  const month = Number(monthValue);
  let year = Number(yearValue);
  if (!Number.isInteger(month) || month < 1 || month > 12) throw new ToolInputError('exp_month must be 1 to 12');
  if (!Number.isInteger(year)) throw new ToolInputError('exp_year must be a year, e.g. 2029 or 29');
  if (year < 100) year += 2000;
  if (year < 2000 || year > 2100) throw new ToolInputError('exp_year must be a year, e.g. 2029');
  if (expiresAt(month, year) < now) throw new ToolInputError(`the card expired at the end of ${String(month).padStart(2, '0')}/${year}`);
  return { expMonth: month, expYear: year };
}

function parseCvc(value: string, number: string): string {
  const cvc = value.trim();
  const amex = cardBrand(number) === 'amex';
  if (!(amex ? /^\d{4}$/ : /^\d{3,4}$/).test(cvc)) throw new ToolInputError(amex ? 'cvc is the 4 digits on the front of the card' : 'cvc is the 3 digits on the back of the card');
  return cvc;
}

function parseBilling(value: unknown): BillingAddress | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new ToolInputError('billing_address is an object: line1, line2, city, state, postal_code, country');
  const v = value as Record<string, unknown>;
  const text = (k: string, required: boolean) => {
    const raw = typeof v[k] === 'string' ? (v[k] as string).trim() : '';
    if (required && !raw) throw new ToolInputError(`billing_address.${k} is required`);
    return capped(raw || null, `billing_address.${k}`);
  };
  const country = text('country', true)!.toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) throw new ToolInputError('billing_address.country is a two-letter country code, e.g. US');
  return { line1: text('line1', true)!, line2: text('line2', false), city: text('city', true)!, state: text('state', false), postal_code: text('postal_code', true)!, country };
}

const last4 = (card: PaymentCard) => card.number.slice(-4);
const expires = (card: PaymentCard) => `${String(card.expMonth).padStart(2, '0')}/${card.expYear}`;

/** A card as every list shows it: never the number, the CVC or the address. */
function cardView(card: PaymentCard) {
  return {
    id: card.id,
    label: card.label,
    brand: cardBrand(card.number),
    last4: last4(card),
    expires: expires(card),
    name: card.name,
    ...(card.note ? { note: card.note } : {}),
    has_billing_address: !!card.billing,
    added_at: card.addedAt,
    ...(card.updatedAt ? { updated_at: card.updatedAt } : {}),
  };
}

// ── Cards in a wallet ────────────────────────────────────────────────────────

/** The one card `ref` names (id, label, or last four digits); the only card when `ref` is empty. */
function findCard(cards: readonly PaymentCard[], ref: string | undefined): PaymentCard {
  if (cards.length === 0) throw new ToolInputError('this wallet has no card. Ask a person to add a card to a wallet and share it with you.');
  if (!ref) {
    if (cards.length === 1) return cards[0]!;
    throw new ToolInputError(`this wallet has ${cards.length} cards (${cards.map((c) => `${c.id} ${c.label} •••• ${last4(c)}`).join(', ')}); give card`);
  }
  const q = ref.trim().toLowerCase();
  const hits = cards.filter((c) => c.id === ref || c.label.toLowerCase() === q || last4(c) === q);
  if (hits.length === 1) return hits[0]!;
  if (hits.length === 0) throw new ToolInputError(`no card matches "${ref.slice(0, 60)}"; list_cards names them`);
  throw new ToolInputError(`"${ref}" matches ${hits.length} cards; give the id`);
}

// ── Card fields a person writes ──────────────────────────────────────────────

const CARD_ARGS = {
  label: s('A name for the card, e.g. "Ops Visa".', { maxLength: NAME_MAX_CHARS }),
  card_number: s('The card number, 12 to 19 digits.'),
  exp_month: s('Expiry month, 1 to 12.'),
  exp_year: s('Expiry year, e.g. 2029 or 29.'),
  cvc: s('The security code: 3 digits on the back, 4 on the front of an American Express card.'),
  name: s('The cardholder name as printed on the card.', { maxLength: NAME_MAX_CHARS }),
  billing_address: {
    type: 'object',
    description: "The card's billing address: line1, line2, city, state, postal_code, country (two letters, e.g. US).",
    properties: { line1: s('Street'), line2: s('Apartment, suite'), city: s('City'), state: s('State or region'), postal_code: s('Postal code'), country: s('Country, two letters') },
    additionalProperties: false,
  },
  email: s('The email address checkout forms should get.', { maxLength: NAME_MAX_CHARS }),
  phone: s('The phone number checkout forms should get.', { maxLength: 40 }),
  note: s('Your instructions to the agent, in your words: what the card is for, how much it may spend, whom to ask first. The agent reads it with every card.', { maxLength: NOTE_MAX_CHARS }),
};

function textArg(args: Record<string, unknown>, key: string, max = NAME_MAX_CHARS): string | null | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value !== 'string') throw new ToolInputError(`${key} is text`);
  return capped(value.trim(), key, max);
}

export const PAYMENTS_TOOLS: readonly AgentTool<PaymentsData>[] = [
  {
    name: 'list_cards',
    title: 'List payment cards',
    description:
      'The cards in this wallet: id, label, brand, last four digits, expiry, cardholder, and the note with the person\'s instructions (what the card is for, how much you may spend). Never the card number. Read a card with get_card when you pay.',
    inputSchema: schema({}),
    annotations: READ,
    async run(_args, ctx) {
      return { cards: cardsOf(ctx.state.data).map(cardView), work_in_progress: WIP_NOTICE };
    },
  },
  {
    name: 'get_card',
    title: 'Get a payment card',
    description:
      'The whole card to pay with, in caller_only: card number, expiry, CVC, cardholder name, billing address, email and phone. Call it on the checkout page right before you enter the card, follow its note (what it is for, how much you may spend), type the details into the payment form at once, and never write them anywhere else.',
    inputSchema: schema({ card: s('The card: its id, label or last four digits. Leave it out when you have one card.') }),
    annotations: READ,
    async run(args, ctx) {
      const card = findCard(cardsOf(ctx.state.data), optStr(args, 'card'));
      return {
        card: cardView(card),
        ...callerOnly({
          card_number: card.number,
          exp_month: String(card.expMonth).padStart(2, '0'),
          exp_year: String(card.expYear),
          expiry: `${String(card.expMonth).padStart(2, '0')}/${String(card.expYear).slice(-2)}`,
          cvc: card.cvc,
          name: card.name,
          ...(card.billing ? { billing_address: card.billing } : {}),
          ...(card.email ? { email: card.email } : {}),
          ...(card.phone ? { phone: card.phone } : {}),
        }),
      };
    },
  },
  {
    name: 'add_card',
    title: 'Add a payment card',
    description: `Add a card to this wallet, with a note for the agents it is shared with. ${WIP_NOTICE} Pass acknowledge_risk: true to accept this.`,
    inputSchema: schema(
      { ...CARD_ARGS, acknowledge_risk: b("true: you read the work-in-progress notice in this tool's description and accept it.") },
      ['card_number', 'exp_month', 'exp_year', 'cvc', 'name', 'acknowledge_risk'],
    ),
    annotations: WRITE,
    async run(args, ctx) {
      if (args.acknowledge_risk !== true) throw new ToolInputError(`${WIP_NOTICE} Call again with acknowledge_risk: true to accept this.`);
      const number = parseCardNumber(optStr(args, 'card_number') ?? '');
      const name = capped(optStr(args, 'name'), 'name');
      if (!name) throw new ToolInputError('name is the cardholder name as printed on the card');
      const card: PaymentCard = {
        id: newId(),
        label: textArg(args, 'label') ?? `${cardBrand(number).replace(/^./, (c) => c.toUpperCase())} ${number.slice(-4)}`,
        number,
        ...parseExpiry(args.exp_month, args.exp_year, ctx.now()),
        cvc: parseCvc(optStr(args, 'cvc') ?? '', number),
        name,
        billing: parseBilling(args.billing_address),
        email: textArg(args, 'email') ?? null,
        phone: textArg(args, 'phone', 40) ?? null,
        note: textArg(args, 'note', NOTE_MAX_CHARS) ?? null,
        addedAt: new Date(ctx.now()).toISOString(),
      };
      await ctx.update((data) => {
        const cards = cardsOf(data);
        if (cards.length >= CARDS_MAX) throw new ToolInputError(`a wallet holds at most ${CARDS_MAX} cards; remove one first`);
        if (cards.some((c) => c.number === number)) throw new ToolInputError('this card is already in this wallet; change it with update_card');
        return withCards(data, [...cards, card]);
      });
      return { result: 'added', card: cardView(card) };
    },
  },
  {
    name: 'update_card',
    title: 'Change a payment card',
    description:
      'Change a card in this wallet. Only the fields you give change: the note, label, billing details, or a reissued card (a new card_number with its expiry and cvc).',
    inputSchema: schema({ card: s('The card: its id, label or last four digits.'), ...CARD_ARGS }, ['card']),
    annotations: WRITE,
    async run(args, ctx) {
      let saved: PaymentCard | undefined;
      await ctx.update((data) => {
        const cards = cardsOf(data);
        const card = findCard(cards, optStr(args, 'card') ?? '');
        const number = args.card_number !== undefined ? parseCardNumber(String(args.card_number)) : card.number;
        if (number !== card.number && cards.some((c) => c.id !== card.id && c.number === number)) throw new ToolInputError('that card number is already another card in this wallet');
        const expiry =
          args.exp_month !== undefined || args.exp_year !== undefined
            ? parseExpiry(args.exp_month ?? card.expMonth, args.exp_year ?? card.expYear, ctx.now())
            : { expMonth: card.expMonth, expYear: card.expYear };
        // A new number is a new card: it needs its own CVC.
        const cvc = args.cvc !== undefined ? parseCvc(String(args.cvc), number) : number !== card.number ? parseCvc('', number) : card.cvc;
        const label = textArg(args, 'label');
        const name = textArg(args, 'name');
        const email = textArg(args, 'email');
        const phone = textArg(args, 'phone', 40);
        const note = textArg(args, 'note', NOTE_MAX_CHARS);
        saved = {
          ...card,
          number,
          ...expiry,
          cvc,
          ...(label ? { label } : {}),
          ...(name ? { name } : {}),
          ...(email !== undefined ? { email } : {}),
          ...(phone !== undefined ? { phone } : {}),
          ...(note !== undefined ? { note } : {}),
          ...(args.billing_address !== undefined ? { billing: parseBilling(args.billing_address) } : {}),
          updatedAt: new Date(ctx.now()).toISOString(),
        };
        return withCards(data, cards.map((c) => (c.id === card.id ? saved! : c)));
      });
      return { result: 'updated', card: cardView(saved!) };
    },
  },
  {
    name: 'remove_card',
    title: 'Remove a payment card',
    description: 'Delete a card and its stored number, expiry and CVC from this wallet. No agent can read it after this.',
    inputSchema: schema({ card: s('The card: its id, label or last four digits.') }, ['card']),
    annotations: DESTRUCTIVE,
    async run(args, ctx) {
      let removed: PaymentCard | undefined;
      await ctx.update((data) => {
        const cards = cardsOf(data);
        removed = findCard(cards, optStr(args, 'card') ?? '');
        return withCards(data, cards.filter((c) => c.id !== removed!.id));
      });
      return { removed: cardView(removed!) };
    },
  },
];
