export const phases = ['Planning', 'Rough-in', 'Fabrication & install', 'Closeout'];
export const transitions = {
  decision: {
    Open: ['Under review', 'Decided', 'Canceled'],
    'Under review': ['Open', 'Decided', 'Canceled'],
    Decided: ['Reopened'], Reopened: ['Under review', 'Decided', 'Canceled'], Canceled: []
  },
  milestone: {
    Planned: ['Ready for verification'],
    'Ready for verification': ['Planned', 'Verified complete'],
    'Verified complete': ['Reopened'], Reopened: ['Ready for verification']
  },
  checklist: { Suggested: ['Open', 'Skipped'], Open: ['Done', 'Skipped'], Done: ['Open'], Skipped: ['Suggested'] }
};

const templates = [
  ['Confirm the target budget and contingency', 'Record the approved budget and reserve.'],
  ['Confirm contractor scope, exclusions, permits and insurance', 'Record responsibilities and check the agreement and insurance.'],
  ['Review drawings and site logistics', 'Confirm drawings, access, protection, storage and temporary living arrangements.'],
  ['Confirm lighting, outlets, plumbing and ventilation', 'Record locations, utilities and required inspections.'],
  ['Verify kitchen cabinet plan and appliance models', 'Confirm models and specifications before cabinet release and electrical rough-in.', 'kitchen'],
  ['Verify bath fixture locations', 'Confirm fixture type and placement before plumbing rough-in and vanity fabrication.', 'bath'],
  ['Confirm field measurements and finish quantities', 'Verify dimensions, tile quantities, and countertop and sink details.'],
  ['Confirm order dates and delivery access', 'Record order-by dates, receiving arrangements and install prerequisites.'],
  ['Complete punch list and inspections', 'Capture applicable inspection and permit sign-offs and clear final payment conditions.'],
  ['Collect warranties, manuals and spare materials', 'Record where the household can find closeout documents and materials.']
];

export function suggestions(rooms) {
  return templates.flatMap(([title, detail, keyword], index) => {
    const phase = phases[index < 3 ? 0 : index < 6 ? 1 : index < 8 ? 2 : 3];
    const applicable = keyword ? rooms.filter(room => room.toLowerCase().includes(keyword)) : [''];
    return applicable.map(room => ({ title, detail, phase, room, owner: 'Homeowner', status: 'Suggested', templateVersion: 1 }));
  });
}

export function cents(value, optional = false) {
  const raw = String(value ?? '').trim();
  if (!raw && optional) return null;
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(raw)) throw new Error('Enter a dollar amount with up to two decimal places.');
  const [whole, fractional = ''] = raw.split('.');
  return Number(whole) * 100 + Number(fractional.padEnd(2, '0'));
}

export function totals(costs, payments, budget, asOf) {
  const byCost = new Map();
  const refunds = new Map();
  for (const payment of payments) {
    if (payment.date > asOf) continue;
    if (payment.amount < 0) refunds.set(payment.costId, (refunds.get(payment.costId) ?? 0) - payment.amount);
    byCost.set(payment.costId, (byCost.get(payment.costId) ?? 0) + payment.amount);
  }
  const result = { paid: 0, forecast: 0, committed: 0, outstanding: 0, unknown: 0, headroom: null, discrepancies: 0 };
  for (const cost of costs) {
    const paid = byCost.get(cost.id) ?? 0;
    result.paid += paid;
    if (cost.amount === null && cost.status !== 'Standalone expense') result.unknown++;
    if (cost.status === 'Committed') {
      result.committed += cost.amount ?? 0;
      result.outstanding += Math.max(0, (cost.amount ?? 0) - paid);
      if (cost.amount !== null && paid > cost.amount) result.discrepancies++;
    }
    const recovery = Math.max(0, (cost.recoverable ?? 0) - (refunds.get(cost.id) ?? 0));
    result.forecast += cost.status === 'Standalone expense' ? paid - Math.min(recovery, Math.max(0, paid)) : Math.max(cost.amount ?? 0, paid);
  }
  if (budget !== null) result.headroom = budget - result.forecast;
  return result;
}
