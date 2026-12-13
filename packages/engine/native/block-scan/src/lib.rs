mod deflate;
#[cfg(not(test))]
mod node;
mod viewer;

const SECTION: usize = 4096;
const LIMIT: usize = 512;
const FLAGS: usize = 9;
const DATA: usize = FLAGS + SECTION;
const HITS: usize = DATA + 2048 + 1;
const WORDS: usize = HITS + SECTION + LIMIT;

fn scan(packet: &mut [u32; WORDS]) -> bool {
    let bits = packet[0];
    let base = [packet[1] as i32, packet[2] as i32, packet[3] as i32];
    let radius_squared = packet[4];
    let ordinal = packet[5];
    let limit = packet[6] as usize;
    let mut size = packet[7] as usize;
    let shift = packet[8];
    if !matches!((bits, shift), (4..=8, 0) | (4..=16, 4))
        || !base.iter().all(|value| (-128..=128).contains(value))
        || radius_squared >= 4096
        || ordinal >= 256
        || !(1..=LIMIT).contains(&limit)
        || size > limit
    {
        return false;
    }
    let (source, hits) = packet.split_at_mut(HITS);
    let flags = &source[FLAGS..DATA];
    let data = &source[DATA..];
    let mask = (1 << bits) - 1;
    for index in 0..SECTION {
        let bit = index * bits as usize;
        let word = bit >> 5;
        let value = (data[word] as u64) | ((data[word + 1] as u64) << 32);
        let state = ((value >> (bit & 31)) as u32 & mask) >> shift;
        if flags[state as usize] == 0 {
            continue;
        }
        let local_x = (index & 15) as i32;
        let local_y = (index >> 8) as i32;
        let local_z = ((index >> 4) & 15) as i32;
        let distance =
            (base[0] + local_x).pow(2) + (base[1] + local_y).pow(2) + (base[2] + local_z).pow(2);
        if distance as u32 <= radius_squared {
            let xyz = (local_x << 8) | (local_y << 4) | local_z;
            hits[size] = ((distance as u32) << 20) | (ordinal << 12) | xyz as u32;
            size += 1;
        }
    }
    if size > limit {
        hits[..size].select_nth_unstable(limit);
    }
    packet[7] = size.min(limit) as u32;
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dense_section_keeps_nearest_including_previous_sections() {
        let mut packet = [0; WORDS];
        packet[..9].copy_from_slice(&[4, 0, 0, 0, 1024, 1, 3, 1, 0]);
        packet[FLAGS] = 1;
        packet[HITS] = 1 << 20;
        assert!(scan(&mut packet));
        assert_eq!(packet[7], 3);
        packet[HITS..HITS + 3].sort_unstable();
        assert_eq!(&packet[HITS..HITS + 3], &[4096, 1048576, 1052673]);
    }

    #[test]
    fn rejects_invalid_headers_before_writing() {
        for (field, value) in [
            (0, 0),
            (0, 32),
            (1, 70000),
            (4, 4096),
            (5, 256),
            (6, 513),
            (7, 2),
            (8, 32),
        ] {
            let mut packet = [0; WORDS];
            packet[..9].copy_from_slice(&[4, 0, 0, 0, 256, 0, 1, 0, 0]);
            packet[field] = value;
            assert!(!scan(&mut packet));
        }
    }
}
