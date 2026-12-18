import { describe, expect, it } from 'vitest';
import {
    getSessionNotificationPayload,
    getSessionNotificationTitle,
    type SessionNotificationKind,
} from './pushNotifications';

const KINDS: SessionNotificationKind[] = ['done', 'permission', 'question'];

describe('getSessionNotificationTitle', () => {
    it('maps done notifications to a ready title', () => {
        expect(getSessionNotificationTitle('done')).toBe("It's ready!");
    });

    it('maps permission notifications to a permission title', () => {
        expect(getSessionNotificationTitle('permission')).toBe('Permission request');
    });

    it('maps question notifications to a clarification title', () => {
        expect(getSessionNotificationTitle('question')).toBe('Clarification needed');
    });
});

describe('getSessionNotificationPayload', () => {
    it.each(KINDS)('sends the fixed body for %s notifications', (kind) => {
        const payload = getSessionNotificationPayload(kind, 'session-1');

        expect(payload.title).toBe(getSessionNotificationTitle(kind));
        expect(payload.body).toBe('Tap to open the session');
    });

    it.each(KINDS)('routes %s notifications by session id and url only', (kind) => {
        const { data } = getSessionNotificationPayload(kind, 'session-1');

        expect(data).toEqual({
            sessionId: 'session-1',
            kind,
            url: '/session/session-1',
        });
    });

    it('encodes the session id in the url', () => {
        const { data } = getSessionNotificationPayload('done', 'a/b c');

        expect(data.url).toBe('/session/a%2Fb%20c');
    });
});
