import type { ContextData, ExtractFields, ExtractResponse, StepExtract } from '@noetic-tools/types';
import { ExtractInputSchema, NoeticConfigError } from '@noetic-tools/types';
import { getDefaultRegistrar } from '../types/step-registrar';

/** @public Options for `step.extract`. The field map sets the answer types. */
export type ExtractOpts<F extends ExtractFields, TContext = ContextData, I = unknown> = Omit<
  StepExtract<TContext, I, ExtractResponse<F>>,
  'kind' | 'fields'
> & {
  fields: F;
};

/**
 * Extract typed fields from text or images with Cloudflare Clairic.
 * Uses the step input as text or JSON unless `state` supplies the text.
 *
 * @public
 */
export function extract<const F extends ExtractFields, TContext = ContextData, I = unknown>(
  opts: ExtractOpts<F, TContext, I>,
): StepExtract<TContext, I, ExtractResponse<F>> {
  const { fields, assets, referenceDate, includeQuantiles, returnStateText } = opts;
  const checked = ExtractInputSchema.safeParse({
    state: typeof opts.state === 'function' ? undefined : opts.state,
    fields,
    assets,
    referenceDate,
    includeQuantiles,
    returnStateText,
  });
  if (!opts.id.trim() || !checked.success) {
    throw new NoeticConfigError({
      code: 'INVALID_EXTRACT_STEP',
      message: checked.success
        ? 'An extract step needs a non-empty id.'
        : `Extract step '${opts.id}': ${checked.error.message}`,
      hint: 'Give the step an id and use field and image options supported by Clairic.',
    });
  }
  const built: StepExtract<TContext, I, ExtractResponse<F>> = {
    ...opts,
    fields: checked.data.fields,
    assets: checked.data.assets,
    kind: 'extract',
  };
  getDefaultRegistrar().register(built);
  return built;
}
