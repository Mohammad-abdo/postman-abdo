"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.workspaceController = void 0;
const audit_service_1 = require("../../core/audit/audit.service");
const auth_middleware_1 = require("../../core/middleware/auth.middleware");
const workspace_event_notifier_1 = require("../notifications/workspace-event.notifier");
const workspace_service_1 = require("./workspace.service");
exports.workspaceController = {
    list: async (req, res) => res.json(await workspace_service_1.workspaceService.list((0, auth_middleware_1.currentUserId)(req))),
    create: async (req, res) => res.json(await workspace_service_1.workspaceService.create((0, auth_middleware_1.currentUserId)(req), req.body)),
    update: async (req, res) => {
        const out = await workspace_service_1.workspaceService.update((0, auth_middleware_1.currentUserId)(req), req.params.id, req.body);
        (0, audit_service_1.audit)(req, { action: 'workspace.updated', targetType: 'workspace', targetId: req.params.id, details: { fields: Object.keys(req.body) } });
        res.json(out);
    },
    remove: async (req, res) => {
        await workspace_service_1.workspaceService.remove((0, auth_middleware_1.currentUserId)(req), req.params.id);
        res.json({ ok: true });
    },
    // Member mutations return `{ result, event }`; the event becomes notifications for everyone affected.
    addMember: async (req, res) => {
        const result = (0, workspace_event_notifier_1.withNotification)(await workspace_service_1.workspaceService.addMember((0, auth_middleware_1.currentUserId)(req), req.params.id, req.body));
        (0, audit_service_1.audit)(req, { action: 'workspace.member_added', targetType: 'workspace', targetId: req.params.id, details: { email: req.body.email, role: req.body.role } });
        res.json({ ok: true, ...result });
    },
    removeMember: async (req, res) => {
        const out = (0, workspace_event_notifier_1.withNotification)(await workspace_service_1.workspaceService.removeMember((0, auth_middleware_1.currentUserId)(req), req.params.id, req.params.userId));
        (0, audit_service_1.audit)(req, { action: 'workspace.member_removed', targetType: 'workspace', targetId: req.params.id, details: { userId: req.params.userId } });
        res.json(out);
    },
    updateMember: async (req, res) => {
        const out = (0, workspace_event_notifier_1.withNotification)(await workspace_service_1.workspaceService.updateMember((0, auth_middleware_1.currentUserId)(req), req.params.id, req.params.userId, req.body));
        (0, audit_service_1.audit)(req, { action: 'workspace.member_role', targetType: 'workspace', targetId: req.params.id, details: { userId: req.params.userId, role: req.body.role } });
        res.json(out);
    },
    overview: async (req, res) => res.json(await workspace_service_1.workspaceService.overview((0, auth_middleware_1.currentUserId)(req), req.params.id)),
    insights: async (req, res) => res.json(await workspace_service_1.workspaceService.insights((0, auth_middleware_1.currentUserId)(req), req.params.id, Math.min(Math.max(Number(req.query.days) || 14, 7), 60))),
    tree: async (req, res) => res.json(await workspace_service_1.workspaceService.tree((0, auth_middleware_1.currentUserId)(req), req.params.id)),
    search: async (req, res) => res.json(await workspace_service_1.workspaceService.search((0, auth_middleware_1.currentUserId)(req), req.params.id, String(req.query.q || ''))),
};
