"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.accountRoutes = void 0;
const express_1 = require("express");
const rate_limit_middleware_1 = require("../../core/security/rate-limit.middleware");
const validate_middleware_1 = require("../../core/middleware/validate.middleware");
const account_controller_1 = require("./account.controller");
const audit_service_1 = require("../../core/audit/audit.service");
const auth_middleware_1 = require("../../core/middleware/auth.middleware");
const apikeys_service_1 = require("./apikeys.service");
const account_schema_1 = require("./account.schema");
exports.accountRoutes = (0, express_1.Router)();
exports.accountRoutes.get('/', account_controller_1.accountController.overview);
exports.accountRoutes.put('/profile', (0, validate_middleware_1.validateBody)(account_schema_1.updateProfileSchema), account_controller_1.accountController.updateProfile);
exports.accountRoutes.post('/avatar', (0, validate_middleware_1.validateBody)(account_schema_1.avatarSchema), account_controller_1.accountController.setAvatar);
exports.accountRoutes.put('/password', (0, validate_middleware_1.validateBody)(account_schema_1.changePasswordSchema), account_controller_1.accountController.changePassword);
exports.accountRoutes.post('/logout-all', account_controller_1.accountController.logoutEverywhere);
exports.accountRoutes.get('/activity', account_controller_1.accountController.activity);
exports.accountRoutes.put('/preferences', (0, validate_middleware_1.validateBody)(account_schema_1.preferencesSchema), account_controller_1.accountController.updatePreferences);
/* Bring your own AI key: several keys per person, each can be switched on or off and capped. Secrets never leave the server. */
exports.accountRoutes.get('/ai-usage', async (req, res) => res.json(await (0, apikeys_service_1.aiUsage)((0, auth_middleware_1.currentUserId)(req), Math.min(Math.max(Number(req.query.days) || 30, 1), 90))));
exports.accountRoutes.use('/api-keys', rate_limit_middleware_1.rateLimits.apiKeys());
exports.accountRoutes.get('/api-keys', async (req, res) => res.json(await apikeys_service_1.apiKeysService.list((0, auth_middleware_1.currentUserId)(req))));
exports.accountRoutes.post('/api-keys', (0, validate_middleware_1.validateBody)(apikeys_service_1.createKeySchema), async (req, res) => {
    const out = await apikeys_service_1.apiKeysService.create((0, auth_middleware_1.currentUserId)(req), req.body);
    (0, audit_service_1.audit)(req, { action: 'account.apikey.create', targetType: 'apikey', targetId: out.id, details: { label: out.label } });
    res.status(201).json(out);
});
exports.accountRoutes.patch('/api-keys/:id', (0, validate_middleware_1.validateBody)(apikeys_service_1.updateKeySchema), async (req, res) => {
    const out = await apikeys_service_1.apiKeysService.update((0, auth_middleware_1.currentUserId)(req), String(req.params.id), req.body);
    (0, audit_service_1.audit)(req, { action: 'account.apikey.update', targetType: 'apikey', targetId: out.id, details: { active: out.active, dailyLimit: out.dailyLimit, totalLimit: out.totalLimit } });
    res.json(out);
});
exports.accountRoutes.delete('/api-keys/:id', async (req, res) => {
    const out = await apikeys_service_1.apiKeysService.remove((0, auth_middleware_1.currentUserId)(req), String(req.params.id));
    (0, audit_service_1.audit)(req, { action: 'account.apikey.delete', targetType: 'apikey', targetId: String(req.params.id) });
    res.json(out);
});
exports.accountRoutes.get('/api-keys/providers', (_req, res) => res.json(Object.entries(apikeys_service_1.PROVIDERS).map(([id, p]) => ({ id, name: p.name, ai: p.ai, defaultModel: p.model, hint: p.hint }))));
exports.accountRoutes.post('/api-keys/:id/reveal', async (req, res) => {
    const out = await apikeys_service_1.apiKeysService.reveal((0, auth_middleware_1.currentUserId)(req), String(req.params.id));
    (0, audit_service_1.audit)(req, { action: 'account.apikey.reveal', targetType: 'apikey', targetId: String(req.params.id) });
    res.json(out);
});
exports.accountRoutes.post('/api-keys/:id/test', async (req, res) => res.json(await apikeys_service_1.apiKeysService.test((0, auth_middleware_1.currentUserId)(req), String(req.params.id))));
