export const PACKAGE = '@noeros/template'

export type { GraphTemplate, TemplateContext, TemplateMeta } from './types.ts'
export { TemplateRegistry, splitTemplateSpec } from './registry.ts'
export { loadStaticTemplates, staticTemplate } from './static.ts'
