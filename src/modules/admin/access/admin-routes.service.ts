import { Injectable, type OnModuleInit, RequestMethod } from '@nestjs/common';
import {
  GUARDS_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { MetadataScanner, ModulesContainer } from '@nestjs/core';
import {
  ADMIN_ACCESS,
  ADMIN_ROUTE_PREFIX,
  ADMIN_STEP_UP,
  type AdminAccess,
} from './admin-access';
import { AdminGuard } from './admin.guard';

export type AdminRoute = {
  readonly handler: string;
  readonly method: string;
  /** Under /api, as Express matches it: "admin/staff/:id". */
  readonly path: string;
  readonly access: AdminAccess;
  readonly stepUp: boolean;
};

/**
 * Default deny, checked when the app starts (docs-admin-design.md, section 2, rule 5): a controller under /api/admin without
 * the guard, or a handler that does not say who may call it, stops the app. So does a write that asks for a permission and
 * says neither @RequireStepUp nor @WithoutStepUp (rule 7).
 */
@Injectable()
export class AdminRoutes implements OnModuleInit {
  constructor(private readonly modules: ModulesContainer) {}

  onModuleInit(): void {
    this.list();
  }

  /** Every admin route of the running app, or an error naming the one that is not declared. */
  list(): AdminRoute[] {
    const controllers = new Set<object>();
    for (const { controllers: found } of this.modules.values()) {
      for (const { metatype } of found.values()) {
        if (typeof metatype === 'function') controllers.add(metatype);
      }
    }
    return [...controllers].flatMap((controller) => routesOf(controller));
  }
}

const trim = (path: string) => path.replace(/^\/+|\/+$/g, '');
const asList = (value: unknown): string[] =>
  (Array.isArray(value) ? value : [value]).filter(
    (item): item is string => typeof item === 'string',
  );

export function routesOf(controller: object): AdminRoute[] {
  const bases = asList(Reflect.getMetadata(PATH_METADATA, controller)).map(
    trim,
  );
  const { name, prototype } = controller as {
    name: string;
    prototype: Record<string, object>;
  };
  const routes: AdminRoute[] = [];
  for (const key of new MetadataScanner().getAllMethodNames(prototype)) {
    const handler = prototype[key];
    const verb: unknown = Reflect.getMetadata(METHOD_METADATA, handler);
    if (typeof verb !== 'number') continue;
    const paths = bases.flatMap((base) =>
      asList(Reflect.getMetadata(PATH_METADATA, handler)).map((path) =>
        [base, trim(path)].filter(Boolean).join('/'),
      ),
    );
    for (const path of paths) {
      // Express matches paths whatever their case.
      if (path.split('/')[0].toLowerCase() !== ADMIN_ROUTE_PREFIX) continue;
      const handlerName = `${name}.${key}`;
      const guards: unknown = Reflect.getMetadata(GUARDS_METADATA, controller);
      if (!Array.isArray(guards) || guards[0] !== AdminGuard) {
        throw new Error(
          `${handlerName} is under /${ADMIN_ROUTE_PREFIX} without AdminGuard first: use @AdminController`,
        );
      }
      const access = Reflect.getMetadata(ADMIN_ACCESS, handler) as
        | AdminAccess
        | undefined;
      if (!access) {
        throw new Error(
          `${handlerName} does not say who may call it: add @RequirePermission`,
        );
      }
      const declared: unknown = Reflect.getMetadata(ADMIN_STEP_UP, handler);
      const stepUp = declared === true;
      const method = RequestMethod[verb];
      if (
        access.kind === 'permission' &&
        method !== 'GET' &&
        declared === undefined
      ) {
        throw new Error(
          `${handlerName} changes something without @RequireStepUp`,
        );
      }
      routes.push({ handler: handlerName, method, path, access, stepUp });
    }
  }
  return routes;
}
