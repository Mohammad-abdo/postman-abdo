/**
 * API Intelligence Catalog for App Studio V2.
 * Extracts a redacted, structured knowledge catalog from a Bundle:
 * endpoints, explicit response array paths, read/write flags, capabilities,
 * entity roles, ambiguous fields (e.g. numeric status), and relation analysis status.
 */
import type { FieldRoles } from '../design/design.types';
import type { Bundle, SchemaNode } from '../types';

export interface CatalogEndpoint {
  key: string;
  name: string;
  method: string;
  path: string;
  folders: string[];
  actionIds: string[];
  isWrite: boolean;
  authType: string;
  inputNames: string[];
  arrayPaths: string[][];
  capabilities: {
    pagination: boolean;
    search: boolean;
    filter: boolean;
  };
}

export interface AmbiguousField {
  entityId: string;
  field: string;
  inferredType: string;
  reason: string;
  confidence: 'low' | 'medium';
}

export interface CatalogEntity {
  id: string;
  label: string;
  plural: string;
  card: string;
  roles: FieldRoles;
  ops: {
    action: string;
    intent: string;
    dataPath?: string[];
    roles?: FieldRoles;
    pathParams: string[];
  }[];
  ambiguousFields: AmbiguousField[];
}

export interface ApiIntelligenceCatalog {
  sourceHash: string;
  collectionName: string;
  relationStatus: 'analyzed' | 'unanalyzed';
  endpoints: CatalogEndpoint[];
  entities: CatalogEntity[];
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const PAGINATION_PARAM = /^(page|limit|per_?page|offset|cursor|take|skip)$/i;
const SEARCH_PARAM = /^(q|query|search|keyword|term)$/i;
const FILTER_PARAM = /^(status|category|category_?id|type|sort|order|from|to)$/i;

/** Finds all explicit array paths inside a SchemaNode (without falling back to arbitrary values). */
export function extractArrayPaths(node: SchemaNode | undefined, prefix: string[] = []): string[][] {
  if (!node) return [];
  if (node.type === 'array') return [prefix];
  if (node.type === 'object' && node.properties) {
    const out: string[][] = [];
    for (const [k, child] of Object.entries(node.properties)) {
      out.push(...extractArrayPaths(child, [...prefix, k]));
    }
    return out;
  }
  return [];
}

function detectAmbiguousFields(entityId: string, roles: FieldRoles, bundle: Bundle): AmbiguousField[] {
  const out: AmbiguousField[] = [];
  const statusField = roles.status;
  if (statusField) {
    // Check if any example schema shows status as numeric/integer without clear string labels
    for (const ce of Object.values(bundle.contract.endpoints)) {
      for (const resp of Object.values(ce.responses)) {
        const s = resp.schema?.properties?.[statusField] || resp.schema?.properties?.data?.properties?.[statusField];
        if (s && (s.type === 'integer' || s.type === 'number')) {
          out.push({
            entityId,
            field: statusField,
            inferredType: s.type,
            reason: `Numeric "${statusField}" has no documented enum labels; confirm meaning before displaying badges.`,
            confidence: 'low',
          });
          return out;
        }
      }
    }
  }
  return out;
}

export function buildApiCatalog(bundle: Bundle): ApiIntelligenceCatalog {
  const actionsByEndpoint = new Map<string, string[]>();
  for (const a of Object.values(bundle.schema.actions)) {
    const list = actionsByEndpoint.get(a.endpoint) || [];
    list.push(a.id);
    actionsByEndpoint.set(a.endpoint, list);
  }

  const endpoints: CatalogEndpoint[] = bundle.model.endpoints.map((ep) => {
    const contractEp = bundle.contract.endpoints[ep.key];
    const queryNames = ep.query.map((q) => q.name);
    const inputNames = [
      ...ep.pathParams.map((p) => p.name),
      ...queryNames,
      ...ep.body.fields.map((f) => f.name),
    ];

    const arrayPaths: string[][] = [];
    const seenPath = new Set<string>();
    if (contractEp) {
      for (const resp of Object.values(contractEp.responses)) {
        for (const p of extractArrayPaths(resp.schema)) {
          const key = p.join('.');
          if (!seenPath.has(key)) {
            seenPath.add(key);
            arrayPaths.push(p);
          }
        }
      }
    }

    return {
      key: ep.key,
      name: ep.name,
      method: ep.method,
      path: ep.path,
      folders: ep.folderPath,
      actionIds: actionsByEndpoint.get(ep.key) || [],
      isWrite: !READ_METHODS.has(ep.method.toUpperCase()),
      authType: ep.auth.type,
      inputNames,
      arrayPaths,
      capabilities: {
        pagination: queryNames.some((n) => PAGINATION_PARAM.test(n)),
        search: queryNames.some((n) => SEARCH_PARAM.test(n)),
        filter: queryNames.some((n) => FILTER_PARAM.test(n)),
      },
    };
  });

  const designEntities = bundle.schema.design?.entities || {};
  const entities: CatalogEntity[] = Object.values(designEntities).map((e) => ({
    id: e.id,
    label: e.label,
    plural: e.plural,
    card: e.card,
    roles: e.roles,
    ops: e.ops.map((o) => ({
      action: o.action,
      intent: o.intent,
      dataPath: o.dataPath,
      roles: o.roles,
      pathParams: o.pathParams,
    })),
    ambiguousFields: detectAmbiguousFields(e.id, e.roles, bundle),
  }));

  const relationStatus =
    bundle.graph.resources.length === 0 && bundle.model.endpoints.length > 0 ? 'unanalyzed' : 'analyzed';

  return {
    sourceHash: bundle.model.meta.sourceHash,
    collectionName: bundle.model.meta.name,
    relationStatus,
    endpoints,
    entities,
  };
}
