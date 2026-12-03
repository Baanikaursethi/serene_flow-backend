import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { FirebaseService } from '../firebase';
import { ConfigService } from '@nestjs/config';
import { CreatePostDto, UpdatePostDto, AddReactionDto, AddReplyDto } from './dto';
import { ModerationService } from '../moderation';

@Injectable()
export class SpacesService {
  constructor(
    private firebaseService: FirebaseService,
    private moderationService: ModerationService,
    private configService: ConfigService,
  ) {}

  private get ceoEmail(): string {
    return (this.configService.get<string>('CEO_EMAIL') || 'sereneflow27@gmail.com').toLowerCase();
  }

  private isSameOwner(userPayload: any, authorEmail?: string, authorUid?: string) {
    const email = String(userPayload?.email || '').toLowerCase();
    if (!email) return false;
    const storedEmail = typeof authorEmail === 'string' ? authorEmail.toLowerCase() : null;
    const emailMatch = storedEmail !== null && storedEmail === email;
    const uidMatch = !!authorUid && !!userPayload?.uid && String(authorUid) === String(userPayload.uid);
    return emailMatch || uidMatch;
  }

  /**
   * Fetch all unique non-anonymous author profiles in a single batch.
   * Returns a Map<normalizedEmail, {name, avatar, role}> for O(1) lookup
   * in decoratePost/decorateReply, eliminating the N+1 Firestore read pattern.
   *
   * Base64 avatars (data: URIs) are stripped from list responses — they are
   * 50-200KB each and would bloat the Spaces list response to hundreds of KB.
   * Only Storage URLs (https://) are included. This is safe because the
   * profile screen fetches the full avatar separately via GET /users/me.
   */
  private async batchFetchAuthors(
    emails: string[],
  ): Promise<Map<string, { name: string | null; avatar: string | null; role: string }>> {
    const result = new Map<string, { name: string | null; avatar: string | null; role: string }>();
    const unique = [...new Set(emails.filter(Boolean).map((e) => e.toLowerCase()))];
    if (unique.length === 0) return result;

    const firestore = this.firebaseService.firestore;
    if (firestore) {
      // Firestore getAll() fetches multiple documents in one RPC — no loop
      const docRefs = unique.map((e) => firestore.collection('users').doc(e));
      const docs = await firestore.getAll(...docRefs);
      for (const doc of docs) {
        const data = doc.exists ? doc.data() : null;
        const email = doc.id;
        const rawAvatar: string | null = data?.avatar || null;
        // Strip base64 avatars — only pass through real Storage CDN URLs.
        const avatar = rawAvatar && rawAvatar.startsWith('https://') ? rawAvatar : null;
        result.set(email, {
          name: data?.name || email.split('@')[0],
          avatar,
          role: data?.role || 'user',
        });
      }
    } else {
      const usersMap = this.firebaseService.getCollection('users');
      for (const email of unique) {
        const user = usersMap.get(email);
        const rawAvatar: string | null = user?.avatar || null;
        const avatar = rawAvatar && rawAvatar.startsWith('https://') ? rawAvatar : null;
        result.set(email, {
          name: user?.name || email.split('@')[0],
          avatar,
          role: user?.role || 'user',
        });
      }
    }
    return result;
  }

  private async findPublicAuthor(email?: string) {
    if (!email) return { name: null, avatar: null, role: 'user' };
    const normalized = email.toLowerCase();
    const firestore = this.firebaseService.firestore;
    if (firestore) {
      const doc = await firestore.collection('users').doc(normalized).get();
      const user = doc.exists ? doc.data() : null;
      return {
        name: user?.name || normalized.split('@')[0],
        avatar: user?.avatar || null,
        role: user?.role || 'user',
      };
    }
    const user = this.firebaseService.getCollection('users').get(normalized);
    return {
      name: user?.name || normalized.split('@')[0],
      avatar: user?.avatar || null,
      role: user?.role || 'user',
    };
  }

  private async getStoredProfile(userPayload: any) {
    const email = String(userPayload?.email || '').toLowerCase();
    if (!email) return null;

    const firestore = this.firebaseService.firestore;
    if (firestore) {
      const doc = await firestore.collection('users').doc(email).get();
      return doc.exists ? doc.data() : null;
    }
    return this.firebaseService.getCollection('users').get(email) || null;
  }

  private decorateReplySync(
    reply: any,
    userPayload: any,
    authorCache: Map<string, { name: string | null; avatar: string | null; role: string }>,
    includeAvatars: boolean = true,
  ) {
    const anonymous = !!reply.anonymous;
    if (anonymous) {
      return {
        id: reply.id,
        text: reply.text,
        time: reply.time,
        anonymous: true,
        authorName: null,
        authorAvatar: null,
        authorIsCeo: false,
        isOwner: this.isSameOwner(userPayload, reply.authorEmail, reply.authorUid),
        edited: reply.edited,
      };
    }
    const author = authorCache.get(reply.authorEmail?.toLowerCase()) ?? {
      name: reply.authorEmail?.split('@')[0] ?? null,
      avatar: null,
      role: 'user',
    };
    return {
      id: reply.id,
      text: reply.text,
      time: reply.time,
      anonymous: false,
      authorName: author.name,
      authorAvatar: includeAvatars ? author.avatar : null,
      authorIsCeo: !!(reply.authorEmail?.toLowerCase() === this.ceoEmail),
      isOwner: this.isSameOwner(userPayload, reply.authorEmail, reply.authorUid),
      edited: reply.edited,
    };
  }

  private decoratePostSync(
    post: any,
    userPayload: any,
    authorCache: Map<string, { name: string | null; avatar: string | null; role: string }>,
    includeAvatars: boolean = true,
  ) {
    const anonymous = !!post.anonymous;
    const userEmail = String(userPayload?.email || '').toLowerCase();
    const reactionUsers: Record<string, string[]> = post.reactionUsers || {};
    const replies = (post.replies || []).map((r: any) =>
      this.decorateReplySync(r, userPayload, authorCache, includeAvatars),
    );

    if (anonymous) {
      return {
        id: post.id,
        text: post.text,
        time: post.time,
        anonymous: true,
        authorName: null,
        authorAvatar: null,
        authorIsCeo: false,
        isOwner: this.isSameOwner(userPayload, post.authorEmail, post.authorUid),
        reactions: post.reactions || this.reactionCountsFromUsers(reactionUsers),
        myReactions: this.reactionsForUser(reactionUsers, userEmail),
        replies,
        edited: post.edited,
      };
    }
    const author = authorCache.get(post.authorEmail?.toLowerCase()) ?? {
      name: post.authorEmail?.split('@')[0] ?? null,
      avatar: null,
      role: 'user',
    };
    return {
      id: post.id,
      text: post.text,
      time: post.time,
      anonymous: false,
      authorName: author.name,
      // Avatars are base64 data URIs (50-60KB each) — only include the
      // cached 64px thumbnail, never the full base64, in list responses.
      authorAvatar: includeAvatars ? author.avatar : (author.avatar ? author.avatar : null),
      authorIsCeo: !!(post.authorEmail?.toLowerCase() === this.ceoEmail),
      isOwner: this.isSameOwner(userPayload, post.authorEmail, post.authorUid),
      reactions: post.reactions || this.reactionCountsFromUsers(reactionUsers),
      myReactions: this.reactionsForUser(reactionUsers, userEmail),
      replies,
      edited: post.edited,
    };
  }

  /**
   * Build an author cache for a single post/reply — used by mutation endpoints
   * (createPost, updatePost, addReply, updateReply) that only need one author.
   */
  private async singleAuthorCache(
    ...emails: (string | null | undefined)[]
  ): Promise<Map<string, { name: string | null; avatar: string | null; role: string }>> {
    return this.batchFetchAuthors(emails.filter((e): e is string => !!e));
  }

  async getPosts(userPayload: any) {
    const firestore = this.firebaseService.firestore;
    let posts: any[] = [];

    if (firestore) {
      const snap = await firestore.collection('posts').get();
      posts = snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
    } else {
      const postsMap = this.firebaseService.getCollection('posts');
      posts = Array.from(postsMap.values());
    }

    posts.sort((a: any, b: any) => new Date(b.time).getTime() - new Date(a.time).getTime());

    // Collect all unique non-anonymous author emails across posts and replies,
    // then fetch them all in a single Firestore getAll() call instead of one
    // read per post/reply (N+1 elimination).
    const authorEmails: string[] = [];
    for (const post of posts) {
      if (!post.anonymous && post.authorEmail) authorEmails.push(post.authorEmail);
      for (const reply of post.replies || []) {
        if (!reply.anonymous && reply.authorEmail) authorEmails.push(reply.authorEmail);
      }
    }
    const authorCache = await this.batchFetchAuthors(authorEmails);

    return posts.map((post) => this.decoratePostSync(post, userPayload, authorCache));
  }

  async createPost(userPayload: any, dto: CreatePostDto) {
    await this.moderationService.checkContent({ text: dto.text });

    const email = userPayload.email.toLowerCase();
    const isAnonymous = !!dto.anonymous;
    const firestore = this.firebaseService.firestore;
    const id = 'post_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
    const now = new Date().toISOString();
    const profile = await this.getStoredProfile(userPayload);
    const authorName = isAnonymous ? null : (profile?.name || userPayload.name || email.split('@')[0]);

    const newPost = {
      id,
      text: dto.text,
      time: now,
      anonymous: isAnonymous,
      authorName,
      authorAvatar: isAnonymous ? null : (profile?.avatar || userPayload.avatar || null),
      authorEmail: email,
      authorUid: userPayload.uid,
      reactions: {},
      replies: [],
    };

    if (firestore) {
      await firestore.collection('posts').doc(id).set(newPost);
    } else {
      const postsMap = this.firebaseService.getCollection('posts');
      postsMap.set(id, newPost);
    }

    const cache = await this.singleAuthorCache(isAnonymous ? null : email);
    return this.decoratePostSync(newPost, userPayload, cache);
  }

  async updatePost(userPayload: any, id: string, dto: UpdatePostDto) {
    await this.moderationService.checkContent({ text: dto.text });

    const firestore = this.firebaseService.firestore;
    let post: any = null;

    if (firestore) {
      const docRef = firestore.collection('posts').doc(id);
      const doc = await docRef.get();
      if (!doc.exists) throw new NotFoundException('Community post not found');
      post = { id, ...doc.data() };

      if (!this.isSameOwner(userPayload, post.authorEmail, post.authorUid)) {
        throw new ForbiddenException('You are not authorized to edit another user\'s post');
      }

      const updates = { text: dto.text, edited: new Date().toISOString() };
      await docRef.update(updates);
      const cache = await this.singleAuthorCache(post.authorEmail);
      return this.decoratePostSync({ ...post, ...updates }, userPayload, cache);
    }

    const postsMap = this.firebaseService.getCollection('posts');
    post = postsMap.get(id);
    if (!post) throw new NotFoundException('Community post not found');

    if (!this.isSameOwner(userPayload, post.authorEmail, post.authorUid)) {
      throw new ForbiddenException('You are not authorized to edit another user\'s post');
    }

    post.text = dto.text;
    post.edited = new Date().toISOString();
    postsMap.set(id, post);
    const cache2 = await this.singleAuthorCache(post.authorEmail);
    return this.decoratePostSync(post, userPayload, cache2);
  }

  async deletePost(userPayload: any, id: string) {
    const email = userPayload.email.toLowerCase();
    // CEO override is deliberately based on the configured email, not a
    // client-supplied role, so regular users cannot promote themselves.
    const isCeo = email === this.ceoEmail;
    const firestore = this.firebaseService.firestore;

    if (firestore) {
      const docRef = firestore.collection('posts').doc(id);
      const doc = await docRef.get();
      if (!doc.exists) throw new NotFoundException('Community post not found');
      const post = doc.data();

      if (!isCeo && !this.isSameOwner(userPayload, post?.authorEmail, post?.authorUid)) {
        throw new ForbiddenException('Only the post author or CEO can delete this community post');
      }

      await docRef.delete();
    } else {
      const postsMap = this.firebaseService.getCollection('posts');
      const post = postsMap.get(id);
      if (!post) throw new NotFoundException('Community post not found');

      if (!isCeo && !this.isSameOwner(userPayload, post.authorEmail, post.authorUid)) {
        throw new ForbiddenException('Only the post author or CEO can delete this community post');
      }

      postsMap.delete(id);
    }

    return { message: 'Community post deleted successfully', id };
  }

  /**
   * Helper: compute reaction counts from a reactionUsers map.
   * reactionUsers: { [emoji]: string[] } — list of emails that reacted.
   */
  private reactionCountsFromUsers(reactionUsers: Record<string, string[]>): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const [emoji, users] of Object.entries(reactionUsers)) {
      counts[emoji] = users.length;
    }
    return counts;
  }

  /**
   * Helper: return the list of emoji keys that a given user has reacted with.
   */
  private reactionsForUser(reactionUsers: Record<string, string[]>, email: string): string[] {
    const normalizedEmail = email.toLowerCase();
    return Object.entries(reactionUsers)
      .filter(([, users]) => users.some((user) => user.toLowerCase() === normalizedEmail))
      .map(([emoji]) => emoji);
  }

  private toggleReactionState(post: any, key: string, userEmail: string) {
    const reactionUsers: Record<string, string[]> = {};
    for (const [emoji, users] of Object.entries(post.reactionUsers || {})) {
      if (Array.isArray(users)) reactionUsers[emoji] = [...users];
    }

    // Preserve pre-migration aggregate counts as a baseline. They cannot be
    // attributed to individual users, but must not disappear when a new
    // reaction is added or toggled off.
    const legacyCounts: Record<string, number> = post.legacyReactionCounts
      ? { ...post.legacyReactionCounts }
      : post.reactionUsers
        ? {}
        : { ...(post.reactions || {}) };

    const current = Array.isArray(reactionUsers[key]) ? reactionUsers[key] : [];
    const has = current.some((email) => String(email).toLowerCase() === userEmail);
    const updated = has
      ? current.filter((email) => String(email).toLowerCase() !== userEmail)
      : [...current, userEmail];
    if (updated.length) reactionUsers[key] = updated;
    else delete reactionUsers[key];

    const reactions = this.reactionCountsFromUsers(reactionUsers);
    for (const [emoji, count] of Object.entries(legacyCounts)) {
      const baseline = Number(count);
      if (Number.isFinite(baseline) && baseline > 0) {
        reactions[emoji] = (reactions[emoji] || 0) + baseline;
      }
    }

    return {
      reactionUsers,
      legacyCounts,
      reactions,
      myReactions: this.reactionsForUser(reactionUsers, userEmail),
    };
  }

  async toggleReaction(userPayload: any, id: string, dto: AddReactionDto) {
    const firestore = this.firebaseService.firestore;
    const key = dto.reactionType;
    const userEmail = String(userPayload?.email || '').trim().toLowerCase();

    if (firestore) {
      const docRef = firestore.collection('posts').doc(id);
      return firestore.runTransaction(async (transaction) => {
        const doc = await transaction.get(docRef);
        if (!doc.exists) throw new NotFoundException('Post not found');
        const { reactionUsers, legacyCounts, reactions, myReactions } =
          this.toggleReactionState(doc.data()!, key, userEmail);
        transaction.update(docRef, {
          reactionUsers,
          legacyReactionCounts: legacyCounts,
          reactions,
        });
        return { id, reactions, myReactions };
      });
    }

    const postsMap = this.firebaseService.getCollection('posts');
    const post = postsMap.get(id);
    if (!post) throw new NotFoundException('Post not found');

    const { reactionUsers, legacyCounts, reactions, myReactions } =
      this.toggleReactionState(post, key, userEmail);
    post.reactionUsers = reactionUsers;
    post.legacyReactionCounts = legacyCounts;
    post.reactions = reactions;
    postsMap.set(id, post);
    return { id, reactions, myReactions };
  }

  async addReply(userPayload: any, id: string, dto: AddReplyDto) {
    await this.moderationService.checkContent({ text: dto.text });

    const email = userPayload.email.toLowerCase();
    const isAnonymous = !!dto.anonymous;
    const firestore = this.firebaseService.firestore;
    const replyId = 'rpl_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
    const profile = await this.getStoredProfile(userPayload);

    const newReply = {
      id: replyId,
      text: dto.text,
      time: new Date().toISOString(),
      anonymous: isAnonymous,
      authorName: isAnonymous ? null : (profile?.name || userPayload.name || email.split('@')[0]),
      authorAvatar: isAnonymous ? null : (profile?.avatar || userPayload.avatar || null),
      authorEmail: email,
      authorUid: userPayload.uid,
    };

    if (firestore) {
      const docRef = firestore.collection('posts').doc(id);
      const doc = await docRef.get();
      if (!doc.exists) throw new NotFoundException('Post not found');
      const post = doc.data()!;

      const replies = [...(post.replies || []), newReply];
      await docRef.update({ replies });
      const cache = await this.singleAuthorCache(isAnonymous ? null : email);
      return this.decorateReplySync(newReply, userPayload, cache);
    }

    const postsMap = this.firebaseService.getCollection('posts');
    const post = postsMap.get(id);
    if (!post) throw new NotFoundException('Post not found');

    post.replies = [...(post.replies || []), newReply];
    postsMap.set(id, post);
    const cache2 = await this.singleAuthorCache(isAnonymous ? null : email);
    return this.decorateReplySync(newReply, userPayload, cache2);
  }

  async getReplies(userPayload: any, id: string) {
    const firestore = this.firebaseService.firestore;
    let replies: any[] = [];

    if (firestore) {
      const doc = await firestore.collection('posts').doc(id).get();
      if (!doc.exists) throw new NotFoundException('Post not found');
      replies = doc.data()?.replies || [];
    } else {
      const postsMap = this.firebaseService.getCollection('posts');
      const post = postsMap.get(id);
      if (!post) throw new NotFoundException('Post not found');
      replies = post.replies || [];
    }

    // Batch-fetch all unique reply authors for this post
    const replyEmails = replies.filter((r: any) => !r.anonymous && r.authorEmail).map((r: any) => r.authorEmail);
    const cache = await this.batchFetchAuthors(replyEmails);
    return replies.map((reply) => this.decorateReplySync(reply, userPayload, cache));
  }

  async updateReply(userPayload: any, postId: string, replyId: string, text: string) {
    await this.moderationService.checkContent({ text });
    const firestore = this.firebaseService.firestore;

    if (firestore) {
      const docRef = firestore.collection('posts').doc(postId);
      const doc = await docRef.get();
      if (!doc.exists) throw new NotFoundException('Post not found');
      const post = doc.data()!;
      const replies = [...(post.replies || [])];
      const index = replies.findIndex((reply: any) => reply.id === replyId);
      if (index < 0) throw new NotFoundException('Reply not found');
      const reply = replies[index];
      if (!this.isSameOwner(userPayload, reply.authorEmail, reply.authorUid)) {
        throw new ForbiddenException('You are not authorized to edit another user\'s reply');
      }
      replies[index] = { ...reply, text, edited: new Date().toISOString() };
      await docRef.update({ replies });
      const cache = await this.singleAuthorCache(replies[index].authorEmail);
      return this.decorateReplySync(replies[index], userPayload, cache);
    }

    const postsMap = this.firebaseService.getCollection('posts');
    const post = postsMap.get(postId);
    if (!post) throw new NotFoundException('Post not found');
    const replies = [...(post.replies || [])];
    const index = replies.findIndex((reply: any) => reply.id === replyId);
    if (index < 0) throw new NotFoundException('Reply not found');
    const reply = replies[index];
    if (!this.isSameOwner(userPayload, reply.authorEmail, reply.authorUid)) {
      throw new ForbiddenException('You are not authorized to edit another user\'s reply');
    }
    replies[index] = { ...reply, text, edited: new Date().toISOString() };
    post.replies = replies;
    postsMap.set(postId, post);
    const cache2 = await this.singleAuthorCache(replies[index].authorEmail);
    return this.decorateReplySync(replies[index], userPayload, cache2);
  }

  async deleteReply(userPayload: any, postId: string, replyId: string) {
    const firestore = this.firebaseService.firestore;

    if (firestore) {
      const docRef = firestore.collection('posts').doc(postId);
      const doc = await docRef.get();
      if (!doc.exists) throw new NotFoundException('Post not found');
      const post = doc.data()!;
      const replies = [...(post.replies || [])];
      const reply = replies.find((item: any) => item.id === replyId);
      if (!reply) throw new NotFoundException('Reply not found');
      const isCeo = userPayload.email?.toLowerCase() === this.ceoEmail;
      if (!isCeo && !this.isSameOwner(userPayload, reply.authorEmail, reply.authorUid)) {
        throw new ForbiddenException('Only the reply author or CEO/Admin can delete this reply');
      }
      await docRef.update({ replies: replies.filter((item: any) => item.id !== replyId) });
    } else {
      const postsMap = this.firebaseService.getCollection('posts');
      const post = postsMap.get(postId);
      if (!post) throw new NotFoundException('Post not found');
      const replies = [...(post.replies || [])];
      const reply = replies.find((item: any) => item.id === replyId);
      if (!reply) throw new NotFoundException('Reply not found');
      const isCeo = userPayload.email?.toLowerCase() === this.ceoEmail;
      if (!isCeo && !this.isSameOwner(userPayload, reply.authorEmail, reply.authorUid)) {
        throw new ForbiddenException('Only the reply author or CEO/Admin can delete this reply');
      }
      post.replies = replies.filter((item: any) => item.id !== replyId);
      postsMap.set(postId, post);
    }

    return { message: 'Reply deleted successfully', id: replyId };
  }
}
