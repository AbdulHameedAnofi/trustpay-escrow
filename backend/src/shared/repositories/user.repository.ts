import { prisma } from '../../config/prisma.js';
import { supabase } from '../../config/supabase.js';
import { logger } from '../utils/logger.js';
import { isPrismaEnabled, mapPrismaUserToWire, type UserWire } from './types.js';

export const userRepository = {
  async findByAddress(stellarAddress?: string): Promise<UserWire | null> {
    if (!stellarAddress) return null;

    if (isPrismaEnabled()) {
      const user = await prisma.user.findUnique({
        where: { stellarAddress },
      });
      return user ? mapPrismaUserToWire(user) : null;
    }

    const { data } = await supabase
      .from('users')
      .select('id, stellar_address, email, role, is_client, is_freelancer, created_at')
      .eq('stellar_address', stellarAddress)
      .maybeSingle();

    return (data as UserWire) || null;
  },

  async findByIds(ids: string[]): Promise<UserWire[]> {
    const uniqueIds = [...new Set(ids.filter(Boolean))];
    if (uniqueIds.length === 0) return [];

    if (isPrismaEnabled()) {
      const users = await prisma.user.findMany({
        where: { id: { in: uniqueIds } },
      });
      return users.map(mapPrismaUserToWire);
    }

    const { data } = await supabase
      .from('users')
      .select('id, stellar_address')
      .in('id', uniqueIds);

    return (data as UserWire[]) || [];
  },

  /**
   * Atomically resolves `users.id` for a normalized Stellar address without overwriting
   * an existing user's role (#342).
   */
  async upsertIdByAddress(
    stellarAddress: string,
    role: 'client' | 'freelancer'
  ): Promise<string | null> {
    if (isPrismaEnabled()) {
      try {
        const user = await prisma.user.upsert({
          where: { stellarAddress },
          update: {},
          create: { stellarAddress, role },
          select: { id: true },
        });
        return user?.id || null;
      } catch (err: any) {
        logger.error(`Failed to upsert ${role} user record via Prisma`, { error: err?.message || err });
        return null;
      }
    }

    const { error: upsertError } = await supabase
      .from('users')
      .upsert([{ stellar_address: stellarAddress, role }], {
        onConflict: 'stellar_address',
        ignoreDuplicates: true,
      });

    if (upsertError) {
      logger.error(`Failed to upsert ${role} user record`, { error: upsertError });
      return null;
    }

    const { data: user, error: selectError } = await supabase
      .from('users')
      .select('id')
      .eq('stellar_address', stellarAddress)
      .maybeSingle();

    if (selectError || !user?.id) {
      logger.error(`Failed to read back ${role} user record`, { error: selectError });
      return null;
    }

    return user.id;
  },

  /**
   * Resolves a user ID by Stellar address. Arbiters must already be registered;
   * freelancers are created on demand.
   */
  async resolveIdForRole(
    stellarAddress: string,
    role: 'freelancer' | 'arbiter'
  ): Promise<string | null> {
    if (isPrismaEnabled()) {
      const existing = await prisma.user.findUnique({
        where: { stellarAddress },
        select: { id: true },
      });
      if (existing?.id) return existing.id;
      if (role === 'arbiter') return null;

      const created = await prisma.user.create({
        data: { stellarAddress, role },
        select: { id: true },
      });
      return created?.id || null;
    }

    const { data: user } = await supabase
      .from('users')
      .select('id')
      .eq('stellar_address', stellarAddress)
      .maybeSingle();

    if (user?.id) return user.id;
    if (role === 'arbiter') return null;

    const { data: newUser } = await supabase
      .from('users')
      .insert([{ stellar_address: stellarAddress, role }])
      .select('id')
      .single();

    return newUser?.id || null;
  },
};
