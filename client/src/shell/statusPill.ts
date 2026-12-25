import type { VanStatus } from '../command/types';

/** A van's status pill (Vehicle header, the map's van card): background, text and dot colour. */
export const PILL: Record<VanStatus, [string, string, string]> = {
  critical: ['#FDECE8', '#B4301A', '#E8492F'], watch: ['#FDF3E2', '#8A4D00', '#D98A0B'], moving: ['#F0F0EC', '#2A2D33', '#14161A'],
  charging: ['#E3F4F6', '#0B6874', '#0B7C8C'], depot: ['#F0F0EC', '#4A505A', '#6B717C'],
};
