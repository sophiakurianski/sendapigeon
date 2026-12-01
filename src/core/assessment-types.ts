export type NextAction = 'reach_out' | 'follow_up' | 'nurture' | 'do_not_contact' | 'review';
export interface Decision<T extends string> {
  value: T;
  confidence: number;
}
export interface Assessment {
  provider: 'typesafe';
  model: string;
  assessedAt: string;
  /** Fingerprint of the source records and selling context, excluding AI output. */
  sourceHash: string;
  noteIds: string[];
  action: Decision<NextAction>;
  buyer: Decision<'unlikely' | 'possible' | 'likely' | 'unknown'>;
  fit: Decision<'poor' | 'partial' | 'strong' | 'unknown'>;
  vibe: Decision<'positive' | 'neutral' | 'mixed' | 'negative' | 'unknown'>;
  pursuit: Decision<'pursue' | 'nurture' | 'pass' | 'review'>;
}
export interface AiSettings {
  productContext: string;
}

/** The action we expose to a user or turn into a todo, accounting for uncertainty. */
export function recommendedAction(a: Assessment): NextAction {
  if (a.action.value === 'do_not_contact' || a.pursuit.value === 'pass') return 'do_not_contact';
  if (a.action.confidence < 0.65 || a.pursuit.confidence < 0.65 || a.pursuit.value === 'review') return 'review';
  return a.action.value;
}
