import AjvDraft04Module from 'ajv-draft-04'
import type { AnySchema, ValidateFunction } from 'ajv-draft-04'

export function compileDraft04Schema(schema: AnySchema): ValidateFunction {
    return new AjvDraft04Module.default({ strict: false }).compile(schema)
}
