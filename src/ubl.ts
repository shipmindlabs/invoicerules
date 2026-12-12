/**
 * Writing the document as UBL 2.1 — an Invoice or a CreditNote, the syntax
 * Peppol carries and Belgium mandates from January 2026.
 *
 * Source for the Belgian date:
 * https://einvoice.belgium.be/en/article/structured-electronic-invoices-between-companies-are-compulsory-2026
 *
 * One mapping writes both. The document type code decides the root element, the
 * line element and the quantity element; parties, allowances and charges, the
 * VAT breakdown and the totals are the same document either way, so a credit
 * note is a type code rather than a second implementation.
 *
 * Writing only. Reading UBL means an XML parser, and Node has none in its
 * standard library — so a reader would either drag in a dependency or ship a
 * hand-rolled parser, and a hand-rolled XML parser is a security bug with a
 * release schedule. It is listed as missing rather than half-built.
 */

import { Decimal } from "./decimal.ts";
import { syntaxFor } from "./paths.ts";
import { validate } from "./rules.ts";
import type {
  AllowanceCharge,
  Invoice,
  LineAllowanceCharge,
  Party,
  Payee,
  PaymentMeans,
  PrecedingInvoice,
  VatBreakdown,
} from "./model.ts";

export class InvalidInvoice extends Error {
  readonly violations: readonly { rule: string; message: string }[];

  constructor(violations: readonly { rule: string; message: string }[]) {
    super(
      "the invoice does not satisfy EN 16931 and would be rejected:\n" +
        violations.map((v) => `  ${v.rule}: ${v.message}`).join("\n"),
    );
    this.violations = violations;
  }
}

/** The Peppol BIS Billing 3.0 customization, which is what most receivers expect. */
export const PEPPOL_BIS_3 =
  "urn:cen.eu:en16931:2017#compliant#urn:fdc:peppol.eu:2017:poacc:billing:3.0";
export const PEPPOL_PROFILE = "urn:fdc:peppol.eu:2017:poacc:billing:01:1.0";

/** BT-130 as UN/ECE Recommendation 20 writes one item, which is a piece and not an hour. */
const ONE_ITEM = "C62";

export type UblOptions = {
  readonly customizationId?: string;
  readonly profileId?: string;
  /**
   * Write the document even if the rules do not pass. Off by default: sending
   * an invoice that fails validation into a clearance system means it was never
   * issued, and finding that out from the tax platform costs a day.
   */
  readonly allowInvalid?: boolean;
};

export function toUBL(invoice: Invoice, options: UblOptions = {}): string {
  if (!options.allowInvalid) {
    const result = validate(invoice);
    if (!result.ok) throw new InvalidInvoice(result.fatal);
  }

  const syntax = syntaxFor(invoice);
  const currency = invoice.currency;
  const totals = invoice.totals;
  const adjustments = [
    ...(invoice.allowances ?? []).map((item) => allowanceCharge(item, false, currency, "  ")),
    ...(invoice.charges ?? []).map((item) => allowanceCharge(item, true, currency, "  ")),
  ];
  const lines = invoice.lines.map((line) => {
    const lineAdjustments = [
      ...(line.allowances ?? []).map((item) => allowanceCharge(item, false, currency, "    ")),
      ...(line.charges ?? []).map((item) => allowanceCharge(item, true, currency, "    ")),
    ];
    return `  <cac:${syntax.line}>
    <cbc:ID>${esc(line.id)}</cbc:ID>
    <cbc:${syntax.quantity} unitCode="${esc(unitCode(line.unit))}">${esc(quantityText(line.quantity))}</cbc:${syntax.quantity}>
    <cbc:LineExtensionAmount currencyID="${esc(currency)}">${esc(line.netAmount)}</cbc:LineExtensionAmount>
${lineAdjustments.length > 0 ? lineAdjustments.join("\n") + "\n" : ""}    <cac:Item>
      <cbc:Name>${esc(line.name)}</cbc:Name>
      <cac:ClassifiedTaxCategory>
        <cbc:ID>${esc(line.vatCategory)}</cbc:ID>
        <cbc:Percent>${esc(line.vatRate)}</cbc:Percent>
        <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>
      </cac:ClassifiedTaxCategory>
    </cac:Item>
    <cac:Price>
      <cbc:PriceAmount currencyID="${esc(currency)}">${esc(line.netPrice)}</cbc:PriceAmount>
    </cac:Price>
  </cac:${syntax.line}>`;
  });

  const dueDate =
    invoice.dueDate && syntax.dueDate
      ? `  <cbc:${syntax.dueDate}>${esc(invoice.dueDate)}</cbc:${syntax.dueDate}>\n`
      : "";
  // A credit note has no DueDate element, so BT-9 goes where UBL keeps it
  // there: inside the first payment instruction. With no instruction at all
  // there is nowhere to write it, which the rules warn about.
  const dueInInstruction = syntax.dueDate ? undefined : invoice.dueDate;
  const instructions = (invoice.paymentMeans ?? []).map((means, index) =>
    paymentMeans(means, index === 0 ? dueInInstruction : undefined),
  );
  const payee = invoice.payee ? payeeParty(invoice.payee) + "\n" : "";
  const means = instructions.length > 0 ? instructions.join("\n") + "\n" : "";
  const orderReference = invoice.purchaseOrderReference
    ? `  <cac:OrderReference><cbc:ID>${esc(invoice.purchaseOrderReference)}</cbc:ID></cac:OrderReference>\n`
    : "";
  const referred = (invoice.precedingInvoices ?? []).map(billingReference);
  const billingReferences = referred.length > 0 ? referred.join("\n") + "\n" : "";
  const paymentTerms = invoice.paymentTerms
    ? `  <cac:PaymentTerms><cbc:Note>${esc(invoice.paymentTerms)}</cbc:Note></cac:PaymentTerms>\n`
    : "";
  const continuation = " ".repeat(syntax.root.length + 2);

  return `<?xml version="1.0" encoding="UTF-8"?>
<${syntax.root} xmlns="${syntax.namespace}"
${continuation}xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
${continuation}xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:CustomizationID>${esc(options.customizationId ?? PEPPOL_BIS_3)}</cbc:CustomizationID>
  <cbc:ProfileID>${esc(options.profileId ?? PEPPOL_PROFILE)}</cbc:ProfileID>
  <cbc:ID>${esc(invoice.id)}</cbc:ID>
  <cbc:IssueDate>${esc(invoice.issueDate)}</cbc:IssueDate>
${dueDate}  <cbc:${syntax.typeCode}>${esc(invoice.typeCode)}</cbc:${syntax.typeCode}>
  <cbc:DocumentCurrencyCode>${esc(currency)}</cbc:DocumentCurrencyCode>
${orderReference}${billingReferences}  <cac:AccountingSupplierParty>
${party(invoice.seller)}
  </cac:AccountingSupplierParty>
  <cac:AccountingCustomerParty>
${party(invoice.buyer)}
  </cac:AccountingCustomerParty>
${payee}${means}${paymentTerms}${adjustments.length > 0 ? adjustments.join("\n") + "\n" : ""}  <cac:TaxTotal>
    <cbc:TaxAmount currencyID="${esc(currency)}">${esc(totals.taxTotal)}</cbc:TaxAmount>
${invoice.vatBreakdown.map((group) => subtotal(group, currency)).join("\n")}
  </cac:TaxTotal>
  <cac:LegalMonetaryTotal>
    <cbc:LineExtensionAmount currencyID="${esc(currency)}">${esc(totals.lineTotal)}</cbc:LineExtensionAmount>
    <cbc:TaxExclusiveAmount currencyID="${esc(currency)}">${esc(totals.taxExclusive)}</cbc:TaxExclusiveAmount>
    <cbc:TaxInclusiveAmount currencyID="${esc(currency)}">${esc(totals.taxInclusive)}</cbc:TaxInclusiveAmount>
${totals.allowanceTotal ? `    <cbc:AllowanceTotalAmount currencyID="${esc(currency)}">${esc(totals.allowanceTotal)}</cbc:AllowanceTotalAmount>\n` : ""}${totals.chargeTotal ? `    <cbc:ChargeTotalAmount currencyID="${esc(currency)}">${esc(totals.chargeTotal)}</cbc:ChargeTotalAmount>\n` : ""}${totals.prepaid ? `    <cbc:PrepaidAmount currencyID="${esc(currency)}">${esc(totals.prepaid)}</cbc:PrepaidAmount>\n` : ""}${totals.rounding ? `    <cbc:PayableRoundingAmount currencyID="${esc(currency)}">${esc(totals.rounding)}</cbc:PayableRoundingAmount>\n` : ""}    <cbc:PayableAmount currencyID="${esc(currency)}">${esc(totals.payable)}</cbc:PayableAmount>
  </cac:LegalMonetaryTotal>
${lines.join("\n")}
</${syntax.root}>
`;
}

/** BT-129 as plain decimal text, so a small quantity never reaches the document as "1e-7". */
function quantityText(value: string | number): string {
  try {
    return Decimal.parse(value).toString();
  } catch {
    // Not a number at all: the rules refuse it, and allowInvalid asked for the document anyway.
    return String(value);
  }
}

/** BT-130. The element cannot be written without a unit, so a line that gives none counts items. */
function unitCode(unit: string | undefined): string {
  const code = unit?.trim();
  return code ? code : ONE_ITEM;
}

function party(party: Party): string {
  return `    <cac:Party>
${party.identification?.vatId ? `      <cac:PartyTaxScheme>
        <cbc:CompanyID>${esc(party.identification.vatId)}</cbc:CompanyID>
        <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>
      </cac:PartyTaxScheme>\n` : ""}      <cac:PostalAddress>
${party.address.line1 ? `        <cbc:StreetName>${esc(party.address.line1)}</cbc:StreetName>\n` : ""}${party.address.city ? `        <cbc:CityName>${esc(party.address.city)}</cbc:CityName>\n` : ""}${party.address.postalCode ? `        <cbc:PostalZone>${esc(party.address.postalCode)}</cbc:PostalZone>\n` : ""}        <cac:Country>
          <cbc:IdentificationCode>${esc(party.address.countryCode)}</cbc:IdentificationCode>
        </cac:Country>
      </cac:PostalAddress>
      <cac:PartyLegalEntity>
        <cbc:RegistrationName>${esc(party.name)}</cbc:RegistrationName>
${party.identification?.legalId ? `        <cbc:CompanyID>${esc(party.identification.legalId)}</cbc:CompanyID>\n` : ""}      </cac:PartyLegalEntity>
    </cac:Party>`;
}

/**
 * BG-10. The payee is named beside the seller rather than in place of it: the
 * seller is who supplied, the payee is only who is paid.
 */
function payeeParty(payee: Payee): string {
  const parts = ["  <cac:PayeeParty>"];
  if (payee.id) {
    parts.push(`    <cac:PartyIdentification><cbc:ID>${esc(payee.id)}</cbc:ID></cac:PartyIdentification>`);
  }
  parts.push(`    <cac:PartyName><cbc:Name>${esc(payee.name)}</cbc:Name></cac:PartyName>`);
  if (payee.legalId) {
    parts.push(`    <cac:PartyLegalEntity><cbc:CompanyID>${esc(payee.legalId)}</cbc:CompanyID></cac:PartyLegalEntity>`);
  }
  parts.push("  </cac:PayeeParty>");
  return parts.join("\n");
}

/**
 * BG-3, which a credit note uses to name what it credits. UBL keeps it as a
 * reference to a document rather than a copy of it, which is where a receiver
 * looks to match the correction back to the invoice it corrects.
 */
function billingReference(reference: PrecedingInvoice): string {
  const parts = [
    "  <cac:BillingReference>",
    "    <cac:InvoiceDocumentReference>",
    `      <cbc:ID>${esc(reference.id)}</cbc:ID>`,
  ];
  if (reference.issueDate) {
    parts.push(`      <cbc:IssueDate>${esc(reference.issueDate)}</cbc:IssueDate>`);
  }
  parts.push("    </cac:InvoiceDocumentReference>", "  </cac:BillingReference>");
  return parts.join("\n");
}

/** BG-16, and BG-17 inside it. BT-82 is an attribute of the code, not an element. */
function paymentMeans(means: PaymentMeans, dueDate: string | undefined): string {
  const name = means.name ? ` name="${esc(means.name)}"` : "";
  const parts = [
    "  <cac:PaymentMeans>",
    `    <cbc:PaymentMeansCode${name}>${esc(means.typeCode)}</cbc:PaymentMeansCode>`,
  ];
  if (dueDate) parts.push(`    <cbc:PaymentDueDate>${esc(dueDate)}</cbc:PaymentDueDate>`);
  if (means.remittanceInformation) {
    parts.push(`    <cbc:PaymentID>${esc(means.remittanceInformation)}</cbc:PaymentID>`);
  }
  const account = means.creditTransfer;
  if (account) {
    parts.push("    <cac:PayeeFinancialAccount>", `      <cbc:ID>${esc(account.accountId)}</cbc:ID>`);
    if (account.accountName) parts.push(`      <cbc:Name>${esc(account.accountName)}</cbc:Name>`);
    if (account.bic) {
      parts.push(
        "      <cac:FinancialInstitutionBranch>",
        `        <cbc:ID>${esc(account.bic)}</cbc:ID>`,
        "      </cac:FinancialInstitutionBranch>",
      );
    }
    parts.push("    </cac:PayeeFinancialAccount>");
  }
  parts.push("  </cac:PaymentMeans>");
  return parts.join("\n");
}

/**
 * One AllowanceCharge element. A line level one carries no TaxCategory: it
 * belongs to the line, which states the category once in its Item.
 */
function allowanceCharge(
  item: AllowanceCharge | LineAllowanceCharge,
  isCharge: boolean,
  currency: string,
  indent: string,
): string {
  const parts = [
    `${indent}<cac:AllowanceCharge>`,
    `${indent}  <cbc:ChargeIndicator>${isCharge}</cbc:ChargeIndicator>`,
  ];
  if (item.reasonCode) {
    parts.push(`${indent}  <cbc:AllowanceChargeReasonCode>${esc(item.reasonCode)}</cbc:AllowanceChargeReasonCode>`);
  }
  if (item.reason) {
    parts.push(`${indent}  <cbc:AllowanceChargeReason>${esc(item.reason)}</cbc:AllowanceChargeReason>`);
  }
  if (item.percentage) {
    parts.push(`${indent}  <cbc:MultiplierFactorNumeric>${esc(item.percentage)}</cbc:MultiplierFactorNumeric>`);
  }
  parts.push(`${indent}  <cbc:Amount currencyID="${esc(currency)}">${esc(item.amount)}</cbc:Amount>`);
  if (item.baseAmount) {
    parts.push(`${indent}  <cbc:BaseAmount currencyID="${esc(currency)}">${esc(item.baseAmount)}</cbc:BaseAmount>`);
  }
  if ("vatCategory" in item) {
    parts.push(
      `${indent}  <cac:TaxCategory>`,
      `${indent}    <cbc:ID>${esc(item.vatCategory)}</cbc:ID>`,
      `${indent}    <cbc:Percent>${esc(item.vatRate)}</cbc:Percent>`,
      `${indent}    <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>`,
      `${indent}  </cac:TaxCategory>`,
    );
  }
  parts.push(`${indent}</cac:AllowanceCharge>`);
  return parts.join("\n");
}

function subtotal(group: VatBreakdown, currency: string): string {
  return `    <cac:TaxSubtotal>
      <cbc:TaxableAmount currencyID="${esc(currency)}">${esc(group.taxableAmount)}</cbc:TaxableAmount>
      <cbc:TaxAmount currencyID="${esc(currency)}">${esc(group.taxAmount)}</cbc:TaxAmount>
      <cac:TaxCategory>
        <cbc:ID>${esc(group.category)}</cbc:ID>
        <cbc:Percent>${esc(group.rate)}</cbc:Percent>
${group.exemptionReasonCode ? `        <cbc:TaxExemptionReasonCode>${esc(group.exemptionReasonCode)}</cbc:TaxExemptionReasonCode>\n` : ""}${group.exemptionReason ? `        <cbc:TaxExemptionReason>${esc(group.exemptionReason)}</cbc:TaxExemptionReason>\n` : ""}        <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>
      </cac:TaxCategory>
    </cac:TaxSubtotal>`;
}

/**
 * Escape text for XML. A company name containing "&" is not exotic — it is
 * every second law firm — and an unescaped one produces a document the receiver
 * cannot parse at all.
 */
function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
