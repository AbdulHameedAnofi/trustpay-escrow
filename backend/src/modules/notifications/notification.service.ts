import { supabase } from '../../config/supabase.js';
import { logger } from '../../shared/utils/logger.js';
import { realtimeService } from '../../services/realtime.service.js';
import { normalizeStellarAddress } from '../../shared/utils/validators.js';

function canonicalAddress(address: string): string {
  return normalizeStellarAddress(address) ?? address.trim().toUpperCase();
}

export interface CreateNotificationInput {
  recipient_address: string;
  sender_address?: string;
  project_id?: string;
  type: string;
  title: string;
  message: string;
  link?: string;
}

export function buildProjectLink(projectId: string): string {
  return `/projects/${projectId}`;
}

export async function createNotification(input: CreateNotificationInput) {
  try {
    if (!input.recipient_address || !input.title || !input.message) {
      logger.warn('Skipping notification creation: missing required fields', input);
      return null;
    }

    const recipientAddress = canonicalAddress(input.recipient_address);
    const senderAddress = input.sender_address ? canonicalAddress(input.sender_address) : null;

    const { data, error } = await supabase
      .from('notifications')
      .insert([
        {
          recipient_address: recipientAddress,
          sender_address: senderAddress,
          project_id: input.project_id || null,
          type: input.type,
          title: input.title,
          message: input.message,
          link: input.link || null,
          is_read: false,
        },
      ])
      .select('*')
      .single();

    if (error) {
      logger.error('Error creating notification in Supabase:', error);
      return null;
    }

    logger.info(`Notification created successfully for recipient ${recipientAddress}: ${input.title}`);

    // Push notification in real time to connected SSE clients for this user
    try {
      realtimeService.broadcastToUser(recipientAddress, 'notification', data);
    } catch (sseErr) {
      logger.warn('Failed to broadcast notification via SSE:', sseErr);
    }

    return data;
  } catch (err) {
    logger.error('Unexpected error creating notification:', err);
    return null;
  }
}

export async function getUserNotifications(recipientAddress: string, limit = 50) {
  const canonical = canonicalAddress(recipientAddress);
  try {
    const boundedLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
    const { data: notifications, error } = await supabase
      .from('notifications')
      .select('*')
      .eq('recipient_address', canonical)
      .order('created_at', { ascending: false })
      .limit(boundedLimit);

    if (error) {
      logger.error(`Error fetching notifications for ${recipientAddress}:`, error);
      throw error;
    }

    const { count: unreadCount, error: countError } = await supabase
      .from('notifications')
      .select('id', { count: 'exact', head: true })
      .eq('recipient_address', recipientAddress)
      .eq('is_read', false);

    if (countError) throw countError;

    return {
      notifications: notifications || [],
      unreadCount: unreadCount ?? 0,
    };
  } catch (err) {
    logger.error('Unexpected error fetching user notifications:', err);
    throw err;
  }
}

export async function markAsRead(id: string, userAddress?: string) {
  try {
    if (userAddress) {
      // Check notification ownership before updating
      const { data: existing, error: fetchErr } = await supabase
        .from('notifications')
        .select('recipient_address')
        .eq('id', id)
        .maybeSingle();

      if (fetchErr) throw fetchErr;
      if (!existing) return null;

      if (existing.recipient_address.toUpperCase() !== userAddress.toUpperCase()) {
        const error: any = new Error('Forbidden: You can only update your own notifications');
        error.status = 403;
        throw error;
      }
    }

    const { data, error } = await supabase
      .from('notifications')
      .update({ is_read: true })
      .eq('id', id)
      .select('*')
      .single();

    if (error) {
      logger.error(`Error marking notification ${id} as read:`, error);
      throw error;
    }

    return data;
  } catch (err) {
    logger.error('Unexpected error marking notification as read:', err);
    throw err;
  }
}

export async function markAllAsRead(recipientAddress: string) {
  try {
    const { data, error } = await supabase
      .from('notifications')
      .update({ is_read: true })
      .eq('recipient_address', recipientAddress)
      .eq('is_read', false)
      .select('*');

    if (error) {
      logger.error(`Error marking all notifications as read for ${recipientAddress}:`, error);
      throw error;
    }

    return data;
  } catch (err) {
    logger.error('Unexpected error marking all notifications as read:', err);
    throw err;
  }
}

export async function deleteNotification(id: string, userAddress?: string) {
  try {
    if (userAddress) {
      // Check notification ownership before deleting
      const { data: existing, error: fetchErr } = await supabase
        .from('notifications')
        .select('recipient_address')
        .eq('id', id)
        .maybeSingle();

      if (fetchErr) throw fetchErr;
      if (!existing) return false;

      if (existing.recipient_address.toUpperCase() !== userAddress.toUpperCase()) {
        const error: any = new Error('Forbidden: You can only delete your own notifications');
        error.status = 403;
        throw error;
      }
    }

    const { error } = await supabase
      .from('notifications')
      .delete()
      .eq('id', id);

    if (error) {
      logger.error(`Error deleting notification ${id}:`, error);
      throw error;
    }

    return true;
  } catch (err) {
    logger.error('Unexpected error deleting notification:', err);
    throw err;
  }
}
