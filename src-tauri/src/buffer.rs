//! Per-connection bounded message buffers.
//!
//! Each connection owns a `MessageBuffer` holding the most recent messages in
//! arrival order. Ids are assigned globally by `AppState` and increase
//! monotonically, so every buffer stays sorted by id and can be binary-searched.

use std::collections::VecDeque;

use crate::processors::ProcessingOutcome;

/// Cached processing result for one specific processing chain.
///
/// `signature` is a hash of the chain that produced `outcome`; the DTO builder
/// recomputes whenever the current chain's signature no longer matches, which
/// implements "chain change re-applies to buffered messages".
#[derive(Debug, Clone)]
pub struct ProcessingCache {
    pub signature: u64,
    pub outcome: ProcessingOutcome,
}

/// A message stored in the in-memory buffer. The payload is always the exact
/// bytes received from the broker; processing never mutates it.
#[derive(Debug, Clone)]
pub struct StoredMessage {
    pub id: u64,
    pub connection_id: String,
    pub received_at: i64,
    pub topic: String,
    pub qos: u8,
    pub retain: bool,
    pub payload: Vec<u8>,
    pub processing_cache: Option<ProcessingCache>,
}

#[allow(dead_code)]
impl StoredMessage {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        id: u64,
        connection_id: impl Into<String>,
        received_at: i64,
        topic: impl Into<String>,
        qos: u8,
        retain: bool,
        payload: impl Into<Vec<u8>>,
    ) -> Self {
        Self {
            id,
            connection_id: connection_id.into(),
            received_at,
            topic: topic.into(),
            qos,
            retain,
            payload: payload.into(),
            processing_cache: None,
        }
    }
}

/// Bounded FIFO buffer for a single connection. Pushing beyond `limit` (or
/// lowering `limit`) evicts only the oldest entries.
#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct MessageBuffer {
    messages: VecDeque<StoredMessage>,
    limit: usize,
}

#[allow(dead_code)]
impl MessageBuffer {
    pub fn new(limit: usize) -> Self {
        Self {
            messages: VecDeque::new(),
            limit,
        }
    }

    pub fn limit(&self) -> usize {
        self.limit
    }

    pub fn len(&self) -> usize {
        self.messages.len()
    }

    pub fn is_empty(&self) -> bool {
        self.messages.is_empty()
    }

    /// Change the capacity; immediately evicts the oldest entries if the new
    /// limit is smaller than the current length. Returns the evicted count.
    pub fn set_limit(&mut self, limit: usize) -> usize {
        self.limit = limit;
        let mut evicted = 0;
        while self.messages.len() > self.limit {
            self.messages.pop_front();
            evicted += 1;
        }
        evicted
    }

    /// Append a message, evicting oldest entries beyond the limit. Returns the
    /// number of evicted messages (0 or 1 for normal limits).
    pub fn push(&mut self, message: StoredMessage) -> usize {
        self.messages.push_back(message);
        let mut evicted = 0;
        while self.messages.len() > self.limit {
            self.messages.pop_front();
            evicted += 1;
        }
        evicted
    }

    pub fn get(&self, id: u64) -> Option<&StoredMessage> {
        let index = self.index_of(id)?;
        self.messages.get(index)
    }

    pub fn get_mut(&mut self, id: u64) -> Option<&mut StoredMessage> {
        let index = self.index_of(id)?;
        self.messages.get_mut(index)
    }

    fn index_of(&self, id: u64) -> Option<usize> {
        let mut low = 0usize;
        let mut high = self.messages.len();
        while low < high {
            let mid = low + (high - low) / 2;
            match self.messages[mid].id.cmp(&id) {
                std::cmp::Ordering::Less => low = mid + 1,
                std::cmp::Ordering::Greater => high = mid,
                std::cmp::Ordering::Equal => return Some(mid),
            }
        }
        None
    }

    pub fn iter(&self) -> impl Iterator<Item = &StoredMessage> {
        self.messages.iter()
    }

    pub fn iter_mut(&mut self) -> impl Iterator<Item = &mut StoredMessage> {
        self.messages.iter_mut()
    }

    /// Remove every message; returns how many were removed.
    pub fn clear(&mut self) -> usize {
        let count = self.messages.len();
        self.messages.clear();
        count
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(id: u64, payload: &str) -> StoredMessage {
        StoredMessage::new(
            id,
            "conn-1",
            1_700_000_000_000 + id as i64,
            "t",
            0,
            false,
            payload,
        )
    }

    #[test]
    fn push_evicts_only_oldest_beyond_limit() {
        let mut buf = MessageBuffer::new(3);
        for id in 1..=5 {
            buf.push(msg(id, &format!("m{id}")));
        }
        let ids: Vec<u64> = buf.iter().map(|m| m.id).collect();
        assert_eq!(ids, vec![3, 4, 5]);
        assert_eq!(buf.len(), 3);
        assert_eq!(buf.limit(), 3);
        // Newest message is intact, oldest are gone.
        assert_eq!(buf.get(5).unwrap().payload, b"m5");
        assert!(buf.get(1).is_none());
        assert!(buf.get(2).is_none());
    }

    #[test]
    fn lowering_limit_evicts_immediately_and_raising_keeps_order() {
        let mut buf = MessageBuffer::new(10);
        for id in 1..=6 {
            buf.push(msg(id, "x"));
        }
        assert_eq!(buf.set_limit(2), 4);
        let ids: Vec<u64> = buf.iter().map(|m| m.id).collect();
        assert_eq!(ids, vec![5, 6]);
        assert_eq!(buf.set_limit(100), 0);
        assert_eq!(buf.len(), 2);
        assert_eq!(buf.limit(), 100);
    }

    #[test]
    fn clear_empties_buffer_and_reports_count() {
        let mut buf = MessageBuffer::new(10);
        for id in 1..=3 {
            buf.push(msg(id, "x"));
        }
        assert_eq!(buf.clear(), 3);
        assert!(buf.is_empty());
        assert_eq!(buf.len(), 0);
        assert!(buf.get(1).is_none());
        // Buffer remains usable after clear.
        buf.push(msg(9, "y"));
        assert_eq!(buf.get(9).unwrap().payload, b"y");
    }

    #[test]
    fn get_finds_entries_by_id_after_eviction() {
        let mut buf = MessageBuffer::new(4);
        for id in 10..20 {
            buf.push(msg(id, "x"));
        }
        let ids: Vec<u64> = buf.iter().map(|m| m.id).collect();
        assert_eq!(ids, vec![16, 17, 18, 19]);
        for id in 16..20 {
            assert_eq!(buf.get(id).unwrap().id, id);
        }
        assert!(buf.get(15).is_none());
        assert!(buf.get(20).is_none());
        buf.get_mut(17).unwrap().payload = b"changed".to_vec();
        assert_eq!(buf.get(17).unwrap().payload, b"changed");
    }

    #[test]
    fn zero_limit_keeps_nothing() {
        let mut buf = MessageBuffer::new(0);
        assert_eq!(buf.push(msg(1, "x")), 1);
        assert!(buf.is_empty());
    }
}
