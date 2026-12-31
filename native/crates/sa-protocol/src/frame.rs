use std::collections::VecDeque;

use thiserror::Error;

use crate::messages::BinaryChunkMeta;

pub const FRAME_HEADER_BYTES: usize = 10;
pub const MAX_CONTROL_PAYLOAD_BYTES: usize = 1024 * 1024; // 1 MiB
pub const MAX_ERR_PAYLOAD_BYTES: usize = 64 * 1024; // 64 KiB
pub const MAX_BINARY_CHUNK_BYTES: usize = 64 * 1024; // 64 KiB raw data per chunk
pub const MAX_BINARY_CHUNK_META_BYTES: usize = 1024;
pub const MAX_BINARY_CHUNK_PAYLOAD_BYTES: usize =
    4 + MAX_BINARY_CHUNK_META_BYTES + MAX_BINARY_CHUNK_BYTES;
pub const PING_PONG_PAYLOAD_BYTES: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum FrameType {
    Req = 1,
    ResOk = 2,
    ResErr = 3,
    Event = 4,
    BinaryChunk = 5,
    Ping = 6,
    Pong = 7,
}

impl FrameType {
    pub fn from_u8(v: u8) -> Result<Self, FrameError> {
        match v {
            1 => Ok(Self::Req),
            2 => Ok(Self::ResOk),
            3 => Ok(Self::ResErr),
            4 => Ok(Self::Event),
            5 => Ok(Self::BinaryChunk),
            6 => Ok(Self::Ping),
            7 => Ok(Self::Pong),
            other => Err(FrameError::InvalidFrameType(other)),
        }
    }

    pub const fn max_payload_bytes(self) -> usize {
        match self {
            Self::Req | Self::ResOk | Self::Event => MAX_CONTROL_PAYLOAD_BYTES,
            Self::ResErr => MAX_ERR_PAYLOAD_BYTES,
            Self::BinaryChunk => MAX_BINARY_CHUNK_PAYLOAD_BYTES,
            Self::Ping | Self::Pong => PING_PONG_PAYLOAD_BYTES,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u8)]
pub enum FramePriority {
    High = 0,
    Normal = 1,
    Low = 2,
}

impl FramePriority {
    pub fn from_u8(v: u8) -> Result<Self, FrameError> {
        match v {
            0 => Ok(Self::High),
            1 => Ok(Self::Normal),
            2 => Ok(Self::Low),
            other => Err(FrameError::InvalidPriority(other)),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub frame_type: FrameType,
    pub priority: FramePriority,
    pub req_id: u32,
    pub payload: Vec<u8>,
}

impl Frame {
    pub fn json<T: serde::Serialize>(
        frame_type: FrameType,
        priority: FramePriority,
        req_id: u32,
        value: &T,
    ) -> Result<Self, FrameError> {
        let payload = serde_json::to_vec(value).map_err(|e| FrameError::Json(e.to_string()))?;
        let limit = frame_type.max_payload_bytes();
        if payload.len() > limit {
            return Err(FrameError::PayloadTooLarge {
                frame_type: frame_type as u8,
                len: payload.len(),
                limit,
            });
        }
        Ok(Self {
            frame_type,
            priority,
            req_id,
            payload,
        })
    }

    pub fn ping(ts_ms: u64) -> Self {
        Self {
            frame_type: FrameType::Ping,
            priority: FramePriority::High,
            req_id: 0,
            payload: ts_ms.to_le_bytes().to_vec(),
        }
    }

    pub fn pong(ts_ms: u64) -> Self {
        Self {
            frame_type: FrameType::Pong,
            priority: FramePriority::High,
            req_id: 0,
            payload: ts_ms.to_le_bytes().to_vec(),
        }
    }
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum FrameError {
    #[error("invalid frame type: {0}")]
    InvalidFrameType(u8),
    #[error("invalid frame priority: {0}")]
    InvalidPriority(u8),
    #[error("frame payload too large (type={frame_type}, len={len}, limit={limit})")]
    PayloadTooLarge { frame_type: u8, len: usize, limit: usize },
    #[error("invalid ping/pong payload length: {0}")]
    InvalidPingLength(usize),
    #[error("invalid binary chunk envelope: {0}")]
    InvalidBinaryChunk(String),
    #[error("json error: {0}")]
    Json(String),
}

pub fn encode_frame(frame: &Frame) -> Result<Vec<u8>, FrameError> {
    let limit = frame.frame_type.max_payload_bytes();
    if frame.payload.len() > limit {
        return Err(FrameError::PayloadTooLarge {
            frame_type: frame.frame_type as u8,
            len: frame.payload.len(),
            limit,
        });
    }
    if matches!(frame.frame_type, FrameType::Ping | FrameType::Pong)
        && frame.payload.len() != PING_PONG_PAYLOAD_BYTES
    {
        return Err(FrameError::InvalidPingLength(frame.payload.len()));
    }
    let mut out = Vec::with_capacity(FRAME_HEADER_BYTES + frame.payload.len());
    out.extend_from_slice(&(frame.payload.len() as u32).to_le_bytes());
    out.push(frame.frame_type as u8);
    out.push(frame.priority as u8);
    out.extend_from_slice(&frame.req_id.to_le_bytes());
    out.extend_from_slice(&frame.payload);
    Ok(out)
}

pub fn encode_binary_chunk_payload(
    meta: &BinaryChunkMeta,
    data: &[u8],
) -> Result<Vec<u8>, FrameError> {
    if data.len() > MAX_BINARY_CHUNK_BYTES {
        return Err(FrameError::PayloadTooLarge {
            frame_type: FrameType::BinaryChunk as u8,
            len: data.len(),
            limit: MAX_BINARY_CHUNK_BYTES,
        });
    }
    let meta_bytes = serde_json::to_vec(meta).map_err(|e| FrameError::Json(e.to_string()))?;
    if meta_bytes.len() > MAX_BINARY_CHUNK_META_BYTES {
        return Err(FrameError::InvalidBinaryChunk(format!(
            "metadata length {} exceeds {}",
            meta_bytes.len(),
            MAX_BINARY_CHUNK_META_BYTES
        )));
    }
    let mut out = Vec::with_capacity(4 + meta_bytes.len() + data.len());
    out.extend_from_slice(&(meta_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(&meta_bytes);
    out.extend_from_slice(data);
    Ok(out)
}

pub fn decode_binary_chunk_payload(payload: &[u8]) -> Result<(BinaryChunkMeta, &[u8]), FrameError> {
    if payload.len() < 4 {
        return Err(FrameError::InvalidBinaryChunk("truncated header".into()));
    }
    let meta_len = u32::from_le_bytes([payload[0], payload[1], payload[2], payload[3]]) as usize;
    if meta_len > MAX_BINARY_CHUNK_META_BYTES || 4 + meta_len > payload.len() {
        return Err(FrameError::InvalidBinaryChunk("invalid meta length".into()));
    }
    let meta_slice = &payload[4..4 + meta_len];
    let data_slice = &payload[4 + meta_len..];
    if data_slice.len() > MAX_BINARY_CHUNK_BYTES {
        return Err(FrameError::PayloadTooLarge {
            frame_type: FrameType::BinaryChunk as u8,
            len: data_slice.len(),
            limit: MAX_BINARY_CHUNK_BYTES,
        });
    }
    let meta: BinaryChunkMeta = serde_json::from_slice(meta_slice)
        .map_err(|e| FrameError::InvalidBinaryChunk(e.to_string()))?;
    Ok((meta, data_slice))
}

#[derive(Debug, Default)]
pub struct FrameDecoder {
    buf: Vec<u8>,
}

impl FrameDecoder {
    pub fn new() -> Self {
        Self { buf: Vec::new() }
    }

    pub fn push(&mut self, bytes: &[u8]) {
        self.buf.extend_from_slice(bytes);
    }

    pub fn buffered_len(&self) -> usize {
        self.buf.len()
    }

    pub fn next_frame(&mut self) -> Result<Option<Frame>, FrameError> {
        if self.buf.len() < FRAME_HEADER_BYTES {
            return Ok(None);
        }
        let payload_len =
            u32::from_le_bytes([self.buf[0], self.buf[1], self.buf[2], self.buf[3]]) as usize;
        let frame_type = FrameType::from_u8(self.buf[4])?;
        let priority = FramePriority::from_u8(self.buf[5])?;
        let req_id = u32::from_le_bytes([self.buf[6], self.buf[7], self.buf[8], self.buf[9]]);
        let limit = frame_type.max_payload_bytes();
        if payload_len > limit {
            self.buf.clear();
            return Err(FrameError::PayloadTooLarge {
                frame_type: frame_type as u8,
                len: payload_len,
                limit,
            });
        }
        if matches!(frame_type, FrameType::Ping | FrameType::Pong)
            && payload_len != PING_PONG_PAYLOAD_BYTES
        {
            self.buf.clear();
            return Err(FrameError::InvalidPingLength(payload_len));
        }
        let total = FRAME_HEADER_BYTES + payload_len;
        if self.buf.len() < total {
            return Ok(None);
        }
        let payload = self.buf[FRAME_HEADER_BYTES..total].to_vec();
        self.buf.drain(..total);
        Ok(Some(Frame {
            frame_type,
            priority,
            req_id,
            payload,
        }))
    }
}

/// Three-tier outbound priority queue: P0 High preempts P1 Normal and P2 Low at every frame boundary.
#[derive(Debug, Default)]
pub struct PriorityOutboundQueue {
    high: VecDeque<Frame>,
    normal: VecDeque<Frame>,
    low: VecDeque<Frame>,
}

impl PriorityOutboundQueue {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, frame: Frame) {
        match frame.priority {
            FramePriority::High => self.high.push_back(frame),
            FramePriority::Normal => self.normal.push_back(frame),
            FramePriority::Low => self.low.push_back(frame),
        }
    }

    pub fn pop_next(&mut self) -> Option<Frame> {
        self.high
            .pop_front()
            .or_else(|| self.normal.pop_front())
            .or_else(|| self.low.pop_front())
    }

    pub fn len(&self) -> usize {
        self.high.len() + self.normal.len() + self.low.len()
    }

    pub fn is_empty(&self) -> bool {
        self.high.is_empty() && self.normal.is_empty() && self.low.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrips_partial_and_sticky_frames() {
        let f1 = Frame::json(
            FrameType::Req,
            FramePriority::Normal,
            42,
            &serde_json::json!({ "method": "session.sync" }),
        )
        .unwrap();
        let f2 = Frame::ping(123456789);
        let mut combined = encode_frame(&f1).unwrap();
        combined.extend_from_slice(&encode_frame(&f2).unwrap());

        let mut dec = FrameDecoder::new();
        for chunk in combined.chunks(3) {
            dec.push(chunk);
        }
        assert_eq!(dec.next_frame().unwrap(), Some(f1));
        assert_eq!(dec.next_frame().unwrap(), Some(f2));
        assert_eq!(dec.next_frame().unwrap(), None);
    }

    #[test]
    fn rejects_oversized_control_frame() {
        let mut bad_header = [0u8; FRAME_HEADER_BYTES];
        let too_big = (MAX_CONTROL_PAYLOAD_BYTES as u32) + 1;
        bad_header[0..4].copy_from_slice(&too_big.to_le_bytes());
        bad_header[4] = FrameType::Req as u8;
        bad_header[5] = FramePriority::Normal as u8;
        let mut dec = FrameDecoder::new();
        dec.push(&bad_header);
        assert!(matches!(
            dec.next_frame(),
            Err(FrameError::PayloadTooLarge { .. })
        ));
    }

    #[test]
    fn preempts_low_priority_chunks_with_high_priority_input() {
        let mut q = PriorityOutboundQueue::new();
        q.push(Frame {
            frame_type: FrameType::BinaryChunk,
            priority: FramePriority::Low,
            req_id: 1,
            payload: vec![0; 16],
        });
        q.push(Frame {
            frame_type: FrameType::Event,
            priority: FramePriority::Normal,
            req_id: 0,
            payload: b"{}".to_vec(),
        });
        q.push(Frame::ping(99));

        assert_eq!(q.pop_next().unwrap().priority, FramePriority::High);
        assert_eq!(q.pop_next().unwrap().priority, FramePriority::Normal);
        assert_eq!(q.pop_next().unwrap().priority, FramePriority::Low);
        assert!(q.is_empty());
    }

    #[test]
    fn roundtrips_binary_chunk_envelope() {
        let meta = BinaryChunkMeta {
            req_id: 7,
            blob_id: "ico-1".into(),
            seq: 0,
            is_final: true,
            total_bytes: 5,
            mime: "image/png".into(),
        };
        let encoded = encode_binary_chunk_payload(&meta, b"hello").unwrap();
        let (decoded_meta, raw) = decode_binary_chunk_payload(&encoded).unwrap();
        assert_eq!(decoded_meta, meta);
        assert_eq!(raw, b"hello");
    }
}
