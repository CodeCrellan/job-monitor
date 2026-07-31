import type { RuntimeConfiguration } from '../config/runtime';

const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string' && item.trim().length > 0);
const isCompanies = (value: unknown): boolean => Array.isArray(value) && value.every((item) => typeof item === 'object' && item !== null && 'name' in item && 'token' in item && typeof item.name === 'string' && item.name.trim() !== '' && typeof item.token === 'string' && item.token.trim() !== '');

export function validateRuntimeConfiguration(value: unknown): string[] {
  if (typeof value !== 'object' || value === null || !('companies' in value) || !('filters' in value)) return ['configuration must contain companies and filters'];
  const { companies, filters } = value as RuntimeConfiguration;
  if (!companies || !isCompanies(companies.greenhouse) || !isCompanies(companies.lever) || !isCompanies(companies.ashby) || companies.greenhouse.length + companies.lever.length + companies.ashby.length === 0) return ['at least one valid company is required'];
  if (!filters || !isStrings(filters.required) || filters.required.length === 0 || !isStrings(filters.bonus) || !isStrings(filters.excluded)) return ['filters must contain non-empty required, bonus, and excluded string lists'];
  if ('matchAll' in filters && (!Array.isArray(filters.matchAll) || !filters.matchAll.every(isStrings))) return ['matchAll must contain string lists'];
  return [];
}
