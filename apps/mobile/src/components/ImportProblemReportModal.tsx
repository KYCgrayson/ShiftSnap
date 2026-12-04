import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import * as ImagePicker from 'expo-image-picker';
import { useTheme } from '../theme';
import { submitImportProblemReport } from '../services/importProblemReport';

interface Props {
  visible: boolean;
  onClose: () => void;
  userId: string;
  scheduleId?: string | null;
  /** The roster photo scanned for this import, if any. */
  rosterImageUri?: string | null;
  /** Names read from the roster, offered as tappable "problem" chips. */
  rowNames: string[];
}

export function ImportProblemReportModal({ visible, onClose, userId, scheduleId, rosterImageUri, rowNames }: Props) {
  const theme = useTheme();
  const { t } = useTranslation();
  const [description, setDescription] = useState('');
  const [attachRoster, setAttachRoster] = useState(true);
  const [extraPhoto, setExtraPhoto] = useState<string | null>(null);
  const [problemNames, setProblemNames] = useState<Set<string>>(new Set());
  const [sending, setSending] = useState(false);

  useEffect(() => {
    if (visible) setAttachRoster(!!rosterImageUri);
  }, [visible, rosterImageUri]);

  const reset = () => {
    setDescription('');
    setExtraPhoto(null);
    setProblemNames(new Set());
  };

  const toggleName = (name: string) => {
    setProblemNames((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name); else next.add(name);
      return next;
    });
  };

  const pickExtraPhoto = async () => {
    try {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        Alert.alert(t('common.error'), t('calendar.photoPermissionDenied'));
        return;
      }
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ImagePicker.MediaTypeOptions.Images,
        quality: 1,
      });
      if (!result.canceled && result.assets?.[0]) setExtraPhoto(result.assets[0].uri);
    } catch {
      Alert.alert(t('common.error'), t('reportProblem.photoFailed'));
    }
  };

  const send = async () => {
    if (sending || !description.trim()) return;
    setSending(true);
    try {
      const photoUris = [
        ...(attachRoster && rosterImageUri ? [rosterImageUri] : []),
        ...(extraPhoto ? [extraPhoto] : []),
      ];
      const receipt = await submitImportProblemReport({
        userId,
        description,
        scheduleId,
        problemNames: [...problemNames],
        photoUris,
      });
      reset();
      onClose();
      Alert.alert(t('reportProblem.sentTitle'), t('reportProblem.sentBody', { receipt }));
    } catch {
      Alert.alert(t('reportProblem.title'), t('reportProblem.failed'));
    } finally {
      setSending(false);
    }
  };

  const names = [...new Set(rowNames.map((n) => n.trim()).filter(Boolean))].slice(0, 50);
  const canSend = !!description.trim() && !sending;

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={() => !sending && onClose()}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.overlay}>
        <View style={[styles.sheet, { backgroundColor: theme.colors.cardBackground }]}>
          <View style={styles.titleRow}>
            <Text style={[styles.title, { color: theme.colors.textPrimary }]}>{t('reportProblem.title')}</Text>
            <TouchableOpacity onPress={onClose} disabled={sending} accessibilityLabel={t('common.cancel')}>
              <Ionicons name="close" size={24} color={theme.colors.textSecondary} />
            </TouchableOpacity>
          </View>
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
            <View style={[styles.notice, { backgroundColor: theme.colors.softCream, borderColor: theme.colors.warning }]}>
              <Ionicons name="information-circle-outline" size={18} color={theme.colors.textPrimary} />
              <Text style={[styles.noticeText, { color: theme.colors.textPrimary }]}>
                {t('reportProblem.disclosure')}
              </Text>
            </View>

            <Text style={[styles.label, { color: theme.colors.textPrimary }]}>{t('reportProblem.descriptionLabel')}</Text>
            <TextInput
              style={[styles.input, {
                color: theme.colors.textPrimary,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.warmWhite,
              }]}
              placeholder={t('reportProblem.descriptionPlaceholder')}
              placeholderTextColor={theme.colors.textMuted}
              value={description}
              onChangeText={setDescription}
              maxLength={2000}
              editable={!sending}
              multiline
              textAlignVertical="top"
            />

            {names.length > 0 && (
              <>
                <Text style={[styles.label, { color: theme.colors.textPrimary }]}>{t('reportProblem.namesLabel')}</Text>
                <View style={styles.chips}>
                  {names.map((name) => {
                    const on = problemNames.has(name);
                    return (
                      <TouchableOpacity
                        key={name}
                        onPress={() => toggleName(name)}
                        disabled={sending}
                        accessibilityRole="checkbox"
                        accessibilityState={{ checked: on }}
                        style={[styles.chip, {
                          borderColor: on ? theme.colors.primary : theme.colors.border,
                          backgroundColor: on ? theme.colors.primary + '20' : 'transparent',
                        }]}
                      >
                        <Text style={{ color: on ? theme.colors.primary : theme.colors.textSecondary }}>{name}</Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              </>
            )}

            {!!rosterImageUri && (
              <TouchableOpacity
                style={styles.checkRow}
                onPress={() => setAttachRoster((v) => !v)}
                disabled={sending}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: attachRoster }}
              >
                <Ionicons
                  name={attachRoster ? 'checkbox' : 'square-outline'}
                  size={22}
                  color={attachRoster ? theme.colors.primary : theme.colors.textMuted}
                />
                <Text style={[styles.checkText, { color: theme.colors.textPrimary }]}>{t('reportProblem.attachRoster')}</Text>
              </TouchableOpacity>
            )}

            {extraPhoto ? (
              <View style={styles.extraRow}>
                <Image source={{ uri: extraPhoto }} style={styles.thumb} />
                <TouchableOpacity onPress={() => setExtraPhoto(null)} disabled={sending}>
                  <Text style={{ color: theme.colors.error }}>{t('reportProblem.removePhoto')}</Text>
                </TouchableOpacity>
              </View>
            ) : (
              <TouchableOpacity style={styles.checkRow} onPress={pickExtraPhoto} disabled={sending}>
                <Ionicons name="image-outline" size={22} color={theme.colors.primary} />
                <Text style={[styles.checkText, { color: theme.colors.primary }]}>{t('reportProblem.addPhoto')}</Text>
              </TouchableOpacity>
            )}
          </ScrollView>

          <TouchableOpacity
            style={[styles.sendButton, { backgroundColor: canSend ? theme.colors.primary : theme.colors.primary + '50' }]}
            disabled={!canSend}
            onPress={send}
          >
            {sending
              ? <ActivityIndicator color={theme.colors.white} />
              : <Text style={[styles.sendText, { color: theme.colors.white }]}>{t('reportProblem.send')}</Text>}
          </TouchableOpacity>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.4)' },
  sheet: { maxHeight: '90%', borderTopLeftRadius: 16, borderTopRightRadius: 16, padding: 16, paddingBottom: 28 },
  titleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 },
  title: { fontSize: 18, fontWeight: '600' },
  content: { gap: 12, paddingBottom: 12 },
  notice: { flexDirection: 'row', gap: 8, padding: 10, borderRadius: 8, borderWidth: 1 },
  noticeText: { flex: 1, fontSize: 13, lineHeight: 19 },
  label: { fontSize: 14, fontWeight: '600' },
  input: { minHeight: 100, borderWidth: 1, borderRadius: 8, padding: 10, fontSize: 15 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { borderWidth: 1, borderRadius: 16, paddingHorizontal: 12, paddingVertical: 6 },
  checkRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 4 },
  checkText: { fontSize: 15, flex: 1 },
  extraRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  thumb: { width: 64, height: 64, borderRadius: 6 },
  sendButton: { marginTop: 8, borderRadius: 10, paddingVertical: 14, alignItems: 'center' },
  sendText: { fontSize: 16, fontWeight: '600' },
});
