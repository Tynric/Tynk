import { create } from 'zustand';
import type { DiscoveredSkill, ScannedSkillRoot, SkillSource } from './types';

export interface SkillSourceStyle {
  en: string;
  zh: string;
  bg: string;
  fg: string;
  border: string;
}

export const SKILL_SOURCE_META: Record<SkillSource, SkillSourceStyle> = {
  tynk: { en: 'Tynk', zh: 'Tynk', bg: '#eff6ff', fg: '#1d4ed8', border: '#bfdbfe' },
  project: { en: 'Project', zh: '项目', bg: '#ecfdf5', fg: '#047857', border: '#a7f3d0' },
  antigravity: { en: 'Antigravity', zh: 'Antigravity', bg: '#f5f3ff', fg: '#6d28d9', border: '#ddd6fe' },
  codex: { en: 'Codex', zh: 'Codex', bg: '#f1f5f9', fg: '#0f172a', border: '#cbd5e1' },
  claude: { en: 'Claude', zh: 'Claude', bg: '#fff7ed', fg: '#c2410c', border: '#fed7aa' },
  qwen: { en: 'Qwen', zh: '千问', bg: '#eef2ff', fg: '#4338ca', border: '#c7d2fe' },
  kimi: { en: 'Kimi', zh: 'Kimi', bg: '#f0f9ff', fg: '#0369a1', border: '#bae6fd' },
  cursor: { en: 'Cursor', zh: 'Cursor', bg: '#f8fafc', fg: '#334155', border: '#cbd5e1' },
  agents: { en: 'Agents', zh: 'Agents', bg: '#fefce8', fg: '#a16207', border: '#fde68a' },
  custom: { en: 'Custom', zh: '自定义', bg: '#fdf2f8', fg: '#be185d', border: '#fbcfe8' },
};

interface SkillsStoreState {
  skills: DiscoveredSkill[];
  roots: ScannedSkillRoot[];
  extraRoots: string[];
  tynkDir: string;
  loading: boolean;
  loaded: boolean;
  lastRoomId?: string;
  loadSkills: (roomId?: string, fresh?: boolean) => Promise<void>;
}

export const useSkillsStore = create<SkillsStoreState>((set, get) => ({
  skills: [],
  roots: [],
  extraRoots: [],
  tynkDir: '',
  loading: false,
  loaded: false,
  lastRoomId: undefined,

  loadSkills: async (roomId, fresh = false) => {
    const state = get();
    if (state.loading && !fresh) return;
    set({ loading: true });
    try {
      const qs = new URLSearchParams();
      if (roomId) qs.set('roomId', roomId);
      if (fresh) qs.set('refresh', '1');
      const res = await fetch(`/api/skills${qs.toString() ? `?${qs.toString()}` : ''}`);
      if (!res.ok) return;
      const data = (await res.json()) as {
        skills?: DiscoveredSkill[];
        roots?: ScannedSkillRoot[];
        extraRoots?: string[];
        tynkDir?: string;
      };
      set({
        skills: Array.isArray(data.skills) ? data.skills : [],
        roots: Array.isArray(data.roots) ? data.roots : [],
        extraRoots: Array.isArray(data.extraRoots) ? data.extraRoots : [],
        tynkDir: data.tynkDir || '',
        loaded: true,
        lastRoomId: roomId,
      });
    } catch {
      // ignore network failure
    } finally {
      set({ loading: false });
    }
  },
}));
